//! `plyfold server install`: the server as a systemd service of the user, which starts with the computer and needs no
//! root. Nothing here is specific to a phone or a computer: it runs `plyfold server run`

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result, bail};
use plyfold_host::control::{Ask, AskError, ServerStatus, ask};
use plyfold_i18n::tr;

use crate::server::{command, say, status};

const UNIT: &str = "plyfold-server.service";
/// The first line of a file this wrote. One without it is the user's own
const OURS: &str = "# Written by `plyfold server install`, which replaces it. Changes belong in: systemctl --user edit plyfold-server";
/// The server gets this long to answer after its start
const ANSWERS_WITHIN: Duration = Duration::from_secs(20);

pub async fn install(state_dir: &Path) -> Result<()> {
    needs_systemd()?;
    let state_dir = std::path::absolute(state_dir)?;
    let file = unit_file()?;
    is_ours(&file)?;
    let was_active = active();
    if !was_active && !matches!(ask::<ServerStatus>(&state_dir, &Ask::Status).await, Err(AskError::NotRunning)) {
        bail!(tr!(
            "サーバーは別の方法ですでに実行されています。終了してから再実行してください",
            "The server already runs in another way. Stop it and run this again",
            "服务器已通过其他方式运行。请先停止它，然后重新运行此命令",
            "El servidor ya se ejecuta de otra forma. Detenlo y vuelve a ejecutar esto",
            "O servidor já está em execução de outra forma. Pare-o e execute isto de novo",
            "Le serveur tourne déjà d'une autre façon. Arrêtez-le, puis relancez cette commande",
            "서버가 이미 다른 방법으로 실행 중입니다. 종료한 뒤 다시 실행하세요",
            "Сервер уже запущен другим способом. Остановите его и выполните команду снова"
        ));
    }
    let unit = unit(&std::env::current_exe()?, &state_dir)?;
    let changed = std::fs::read_to_string(&file).ok().as_deref() != Some(&unit);
    if changed {
        write(&file, &unit)?;
    }
    systemctl(&["daemon-reload"])?;
    // Forgets starts that failed before, which would hold this one back
    let _ = systemctl(&["reset-failed", UNIT]);
    systemctl(&["enable", "--now", UNIT])?;
    say(tr!(
        "サービスを登録しました: {}",
        "Installed the service: {}",
        "已安装服务：{}",
        "Servicio instalado: {}",
        "Serviço instalado: {}",
        "Service installé : {}",
        "서비스를 등록했습니다: {}",
        "Служба установлена: {}",
        file.display()
    ));
    stay_after_logout();
    if was_active {
        // It may be in the middle of work, which a restart would end
        let restart = format!("systemctl --user restart {UNIT}");
        say(tr!(
            "サーバーは以前の状態で実行を継続しています。新しいバージョンと設定は、再起動後に適用されます。再起動すると、実行中の処理は停止します: {restart}",
            "The server goes on as it was. A new version or setting is used after a restart, which ends work in progress: {restart}",
            "服务器仍按原样运行。新版本或新设置在重启后生效，重启会中止正在进行的工作：{restart}",
            "El servidor sigue como estaba. Una versión o un ajuste nuevos se usan tras reiniciarlo, lo que detiene el trabajo en curso: {restart}",
            "O servidor continua como estava. Uma nova versão ou configuração passa a valer após reiniciar, o que interrompe o trabalho em andamento: {restart}",
            "Le serveur continue tel quel. Une nouvelle version ou un nouveau réglage s'applique après un redémarrage, qui arrête le travail en cours : {restart}",
            "서버는 이전 상태로 계속 실행됩니다. 새 버전이나 설정은 재시작 후 적용되며, 재시작하면 진행 중인 작업이 중단됩니다: {restart}",
            "Сервер продолжает работать как раньше. Новая версия или настройка вступит в силу после перезапуска, который прервёт текущую работу: {restart}"
        ));
        return Ok(());
    }
    let started = Instant::now();
    while ask::<ServerStatus>(&state_dir, &Ask::Status).await.is_err() {
        if started.elapsed() > ANSWERS_WITHIN {
            let log = format!("journalctl --user -u {UNIT} -n 50");
            bail!(tr!(
                "サーバーを起動できませんでした。ログを確認するには: {log}",
                "The server did not start. To see its log: {log}",
                "服务器未能启动。查看日志：{log}",
                "El servidor no se inició. Para ver su registro: {log}",
                "O servidor não iniciou. Para ver o log: {log}",
                "Le serveur n'a pas démarré. Pour voir son journal : {log}",
                "서버가 시작되지 않았습니다. 로그 보기: {log}",
                "Сервер не запустился. Журнал: {log}"
            ));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    status(&state_dir).await?;
    let pair = command(&state_dir, "pair");
    say(tr!(
        "スマートフォンやほかのコンピューターを追加するには: {pair}",
        "To add a phone or another computer: {pair}",
        "要添加手机或其他电脑：{pair}",
        "Para añadir un teléfono u otro equipo: {pair}",
        "Para adicionar um telefone ou outro computador: {pair}",
        "Pour ajouter un téléphone ou un autre ordinateur : {pair}",
        "휴대폰이나 다른 컴퓨터를 추가하려면: {pair}",
        "Чтобы добавить телефон или другой компьютер: {pair}"
    ));
    Ok(())
}

pub fn uninstall() -> Result<()> {
    needs_systemd()?;
    let file = unit_file()?;
    if !file.exists() {
        say(tr!(
            "サービスは登録されていません",
            "The service is not installed",
            "未安装服务",
            "El servicio no está instalado",
            "O serviço não está instalado",
            "Le service n'est pas installé",
            "서비스가 등록되어 있지 않습니다",
            "Служба не установлена"
        ));
        return Ok(());
    }
    is_ours(&file)?;
    systemctl(&["disable", "--now", UNIT])?;
    std::fs::remove_file(&file)?;
    systemctl(&["daemon-reload"])?;
    say(tr!(
        "サーバーを停止し、サービスの登録を解除しました。セッションと設定は保持されています",
        "Stopped the server and removed the service. Sessions and settings stay",
        "已停止服务器并移除服务。会话和设置仍保留",
        "Servidor detenido y servicio eliminado. Las sesiones y los ajustes se conservan",
        "Servidor parado e serviço removido. As sessões e configurações continuam",
        "Serveur arrêté et service supprimé. Les sessions et les réglages sont conservés",
        "서버를 중지하고 서비스 등록을 해제했습니다. 세션과 설정은 그대로 있습니다",
        "Сервер остановлен, служба удалена. Сессии и настройки сохранены"
    ));
    Ok(())
}

/// What systemd is told. A server that cannot start (its folder is in use) is tried a few times, then left
fn unit(program: &Path, state_dir: &Path) -> Result<String> {
    let program = quoted(program)?;
    // Only in the arguments: systemd takes the program's name as it is
    let state_dir = quoted(state_dir)?.replace('$', "$$");
    Ok(format!(
        "{OURS}
[Unit]
Description=Plyfold Server
Documentation=https://github.com/Tettu0530/plyfold/blob/main/docs/server.md
StartLimitIntervalSec=120
StartLimitBurst=5

[Service]
ExecStart={program} --state-dir {state_dir} server run
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=default.target
"
    ))
}

fn quoted(path: &Path) -> Result<String> {
    let text = path.to_str().filter(|t| !t.chars().any(char::is_control)).with_context(|| format!("{path:?}"))?;
    Ok(format!("\"{}\"", text.replace('\\', r"\\").replace('"', "\\\"").replace('%', "%%")))
}

fn unit_file() -> Result<PathBuf> {
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).filter(|p| p.is_absolute());
    let config = config.or_else(|| std::env::home_dir().map(|home| home.join(".config"))).context("HOME")?;
    Ok(config.join("systemd/user").join(UNIT))
}

fn is_ours(file: &Path) -> Result<()> {
    match std::fs::read_to_string(file) {
        Ok(text) if text.lines().next() == Some(OURS) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => {
            let file = file.display();
            bail!(tr!(
                "Plyfold 以外が作成したサービスファイルが存在するため、変更せずに終了しました: {file}",
                "There is a service file Plyfold did not write. It was left as it is: {file}",
                "存在并非由 Plyfold 写入的服务文件，已保持原样：{file}",
                "Hay un archivo de servicio que Plyfold no escribió. Se ha dejado como estaba: {file}",
                "Há um arquivo de serviço que o Plyfold não escreveu. Ele foi mantido como estava: {file}",
                "Un fichier de service n'a pas été écrit par Plyfold. Il est resté tel quel : {file}",
                "Plyfold가 만들지 않은 서비스 파일이 있어 그대로 두었습니다: {file}",
                "Найден файл службы, созданный не Plyfold. Он оставлен без изменений: {file}"
            ))
        }
    }
}

fn write(file: &Path, text: &str) -> Result<()> {
    let dir = file.parent().context("no folder")?;
    std::fs::create_dir_all(dir)?;
    let next = dir.join(format!(".{UNIT}.{}", std::process::id()));
    std::fs::File::create(&next)?.write_all(text.as_bytes())?;
    Ok(std::fs::rename(&next, file)?)
}

fn needs_systemd() -> Result<()> {
    let answers = cfg!(target_os = "linux") && systemctl(&["show", "--property=Version"]).is_ok();
    if !answers {
        let run = "plyfold server run";
        bail!(tr!(
            "このユーザーの systemd に接続できません。自動起動を登録するには、systemd を搭載した Linux に、サーバーを実行するユーザーで直接（SSH など）ログインして実行する必要があります。登録せずに実行するには: {run}",
            "Cannot reach this user's systemd. The service needs Linux with systemd, and a login (such as SSH) as the user the server runs as, not `su` or `sudo`. To run it without a service: {run}",
            "无法连接此用户的 systemd。安装服务需要带有 systemd 的 Linux，并以运行服务器的用户直接登录（如 SSH），而不是 `su` 或 `sudo`。不安装服务直接运行：{run}",
            "No se puede acceder al systemd de este usuario. El servicio necesita Linux con systemd y una sesión (por ejemplo, SSH) del usuario que ejecuta el servidor, no `su` ni `sudo`. Para ejecutarlo sin servicio: {run}",
            "Não é possível acessar o systemd deste usuário. O serviço precisa de Linux com systemd e de um login (como SSH) com o usuário que executa o servidor, não `su` ou `sudo`. Para executar sem serviço: {run}",
            "Impossible de joindre le systemd de cet utilisateur. Le service demande Linux avec systemd et une connexion (SSH par exemple) avec l'utilisateur du serveur, pas `su` ni `sudo`. Pour le lancer sans service : {run}",
            "이 사용자의 systemd에 연결할 수 없습니다. 서비스 등록에는 systemd가 있는 Linux와, `su`나 `sudo`가 아닌 서버 실행 사용자의 직접 로그인(SSH 등)이 필요합니다. 서비스 없이 실행: {run}",
            "Не удаётся связаться с systemd этого пользователя. Для службы нужен Linux с systemd и вход (например, по SSH) от имени пользователя сервера, а не `su` или `sudo`. Запуск без службы: {run}"
        ));
    }
    Ok(())
}

fn active() -> bool {
    systemctl(&["is-active", "--quiet", UNIT]).is_ok()
}

fn systemctl(args: &[&str]) -> Result<()> {
    let output = Command::new("systemctl").arg("--user").args(args).output().context("systemctl")?;
    if !output.status.success() {
        bail!("systemctl --user {}: {}", args.join(" "), String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(())
}

/// A user's services end with their last login unless they may linger, and start with the computer only then
fn stay_after_logout() {
    let lingers = || {
        let uid = rustix::process::getuid().as_raw().to_string();
        let shown = Command::new("loginctl").args(["show-user", &uid, "--property=Linger", "--value"]).output();
        shown.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "yes")
    };
    if lingers() {
        return;
    }
    // Many systems allow it for oneself. No question for a password: that is the line below
    let _ = Command::new("loginctl").args(["--no-ask-password", "enable-linger"]).output();
    if !lingers() {
        let allow = "sudo loginctl enable-linger $USER";
        say(tr!(
            "ログアウト後も実行を継続し、コンピューターの起動時に自動的に開始するには、次のコマンドを一度実行してください: {allow}",
            "To keep it running after you log out, and start it with the computer, run once: {allow}",
            "要在注销后继续运行并随电脑启动，请运行一次：{allow}",
            "Para que siga tras cerrar la sesión y se inicie con el equipo, ejecuta una vez: {allow}",
            "Para continuar após sair da sessão e iniciar com o computador, execute uma vez: {allow}",
            "Pour qu'il continue après la déconnexion et démarre avec l'ordinateur, exécutez une fois : {allow}",
            "로그아웃 후에도 계속 실행하고 컴퓨터와 함께 시작하려면 한 번 실행하세요: {allow}",
            "Чтобы сервер работал после выхода и запускался вместе с компьютером, выполните один раз: {allow}"
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_reaches_the_server_as_it_is() {
        let text = unit(Path::new("/opt/a b/plyfold"), Path::new("/home/x/50% \"$HOME\" \\")).unwrap();
        assert!(text.contains(r#"ExecStart="/opt/a b/plyfold" --state-dir "/home/x/50%% \"$$HOME\" \\" server run"#), "{text}");
        assert!(unit(Path::new("/opt/plyfold"), Path::new("/home/x\nExecStart=/bin/other")).is_err());
    }

    #[test]
    fn a_file_the_user_wrote_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("systemd/user").join(UNIT);
        assert!(is_ours(&file).is_ok());
        write(&file, &unit(Path::new("/opt/plyfold"), Path::new("/home/x")).unwrap()).unwrap();
        assert!(is_ours(&file).is_ok());
        std::fs::write(&file, "[Service]\nExecStart=/bin/other\n").unwrap();
        assert!(is_ours(&file).is_err());
    }
}
