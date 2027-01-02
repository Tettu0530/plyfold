//! The ACP Registry (agentclientprotocol.com/registry): the agents that speak ACP, and how to start them. Plyfold lists
//! them, and adds them to config.toml as [agents.<id>]: npx and uvx packages pinned to the registry's version, and
//! binaries downloaded for this system, checked against the registry's sha256 and unpacked under
//! `<state>/agents/<id>/<version>`. A binary without a checksum, or without a build for this system, is not added.
//!
//! Fetched with the system's curl (macOS, Windows 10+ and Linux ship it), so no TLS stack is bundled for this. The last
//! list that arrived is kept in the state directory and used when the network is not there.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use std::sync::{Arc, RwLock};

use plyfold_profile::{AgentDef, Config};
use serde::{Deserialize, Serialize};

const REGISTRY_URL: &str = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
/// Icons are fetched only from the registry's own CDN
const ICON_PREFIX: &str = "https://cdn.agentclientprotocol.com/";
/// Registry entries that are Plyfold's built-in agents (already set up, with their own sign-in and key handling)
const BUILT_IN: [(&str, &str); 4] = [("claude-acp", "claude"), ("codex-acp", "codex"), ("opencode", "opencode"), ("antigravity-acp", "antigravity-acp")];
/// Built-in agents that are binaries: downloaded from the registry the first time a session needs them
pub const DOWNLOADED_ON_USE: [&str; 1] = ["antigravity-acp"];

#[derive(Debug, Deserialize)]
struct Registry {
    agents: Vec<Entry>,
}

#[derive(Debug, Clone, Deserialize)]
struct Entry {
    id: String,
    name: String,
    version: String,
    #[serde(default)]
    description: String,
    repository: Option<String>,
    website: Option<String>,
    license: Option<String>,
    icon: Option<String>,
    #[serde(default)]
    distribution: Distribution,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct Distribution {
    npx: Option<Package>,
    uvx: Option<Package>,
    /// Per system ("darwin-aarch64", "linux-x86_64", "windows-x86_64", ...)
    #[serde(default)]
    binary: BTreeMap<String, Binary>,
}

#[derive(Debug, Clone, Deserialize)]
struct Binary {
    /// An archive (.tar.gz, .tar.bz2, .tar.xz, .zip) or the program itself
    archive: String,
    /// The program, relative to the unpacked archive
    cmd: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct Package {
    package: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
}

/// One registry agent as the UI lists it
#[derive(Debug, Serialize)]
pub struct Listed {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub repository: Option<String>,
    pub website: Option<String>,
    pub license: Option<String>,
    /// The Registry CDN's icon, available before the agent has been added
    pub icon_url: Option<String>,
    /// How it is started: "npx", "uvx" or "binary"
    pub kind: &'static str,
    /// Can be added from here
    pub addable: bool,
    /// Why a binary cannot be added: "platform" (no build for this system) or "checksum" (no sha256 to check it with)
    pub unavailable: Option<&'static str>,
    /// The built-in agent it is, if any
    pub built_in: Option<&'static str>,
    /// The version added to config.toml, if it was
    pub added: Option<String>,
}

fn curl(url: &str) -> Result<Vec<u8>, String> {
    let out = crate::platform::command("curl").args(["-fsSL", "--max-time", "30", "--proto", "=https", url]).output().map_err(|e| format!("curl: {e}"))?;
    if !out.status.success() {
        return Err(plyfold_i18n::tr!(
            "ACP Registry を取得できません: {}",
            "Cannot fetch the ACP Registry: {}",
            "无法获取 ACP Registry：{}",
            "No se puede obtener el ACP Registry: {}",
            "Não é possível obter o ACP Registry: {}",
            "Impossible de récupérer l'ACP Registry : {}",
            "ACP 레지스트리를 가져올 수 없습니다: {0}",
            "Не удалось получить информацию из реестра ACP: {0}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(out.stdout)
}

fn cache_path(state_dir: &Path) -> PathBuf {
    state_dir.join("registry.json")
}

/// The entries that can be used: an id names files here, and one of Plyfold's own agents is only what stands for it
fn parse(bytes: &[u8]) -> Result<Registry, String> {
    let mut reg: Registry = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    let own = plyfold_profile::builtin_agents();
    reg.agents.retain(|e| safe_id(&e.id) && (!own.contains_key(&e.id) || BUILT_IN.iter().any(|(id, _)| *id == e.id)));
    Ok(reg)
}

/// The registry, fresh when the network allows, else the copy from the last time
fn load(state_dir: &Path) -> Result<Registry, String> {
    let cache = cache_path(state_dir);
    let (bytes, fresh) = match curl(REGISTRY_URL) {
        Ok(b) => (b, true),
        Err(e) => (std::fs::read(&cache).map_err(|_| e)?, false),
    };
    let reg = parse(&bytes)?;
    if fresh {
        let _ = std::fs::write(&cache, &bytes);
    }
    Ok(reg)
}

/// How an entry is started, and why Plyfold cannot add it, if it cannot
fn kind(e: &Entry) -> (&'static str, Option<&'static str>) {
    if e.distribution.npx.is_some() {
        ("npx", None)
    } else if e.distribution.uvx.is_some() {
        ("uvx", None)
    } else {
        match binary_for_this_system(e) {
            None => ("binary", Some("platform")),
            Some(b) if b.sha256.as_deref().is_none_or(|s| s.len() != 64) => ("binary", Some("checksum")),
            Some(_) => ("binary", None),
        }
    }
}

/// The registry's names for this system: os-arch, then the musl build on Linux
fn platform_keys() -> Vec<String> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    let key = format!("{os}-{}", std::env::consts::ARCH);
    if os == "linux" { vec![key.clone(), format!("{key}-musl")] } else { vec![key] }
}

fn binary_for_this_system(e: &Entry) -> Option<&Binary> {
    platform_keys().iter().find_map(|k| e.distribution.binary.get(k))
}

pub fn list(state_dir: &Path, agents: &BTreeMap<String, AgentDef>) -> Result<Vec<Listed>, String> {
    let reg = load(state_dir)?;
    let mut out: Vec<Listed> = reg
        .agents
        .into_iter()
        .map(|e| {
            let (kind, unavailable) = kind(&e);
            let built_in = BUILT_IN.iter().find(|(id, _)| *id == e.id).map(|(_, b)| *b);
            let added = agents.get(&e.id).and_then(|a| a.registry_version.clone());
            Listed {
                id: e.id,
                name: e.name,
                version: e.version,
                description: e.description,
                repository: e.repository,
                website: e.website,
                license: e.license,
                icon_url: e.icon.filter(|url| url.starts_with(ICON_PREFIX)),
                kind,
                addable: unavailable.is_none() && built_in.is_none(),
                unavailable,
                built_in,
                added,
            }
        })
        .collect();
    out.sort_by_key(|a| a.name.to_lowercase());
    Ok(out)
}

/// The agent definition for an npx or uvx entry, pinned to the registry's version
fn definition(e: &Entry) -> Option<AgentDef> {
    let (command, mut args, env) = if let Some(p) = &e.distribution.npx {
        // -y: never stop on npx's install prompt (there is no terminal to answer it)
        ("npx", vec!["-y".to_string(), p.package.clone()], p.env.clone())
    } else {
        let p = e.distribution.uvx.as_ref()?;
        ("uvx", vec![p.package.clone()], p.env.clone())
    };
    let p = e.distribution.npx.as_ref().or(e.distribution.uvx.as_ref())?;
    args.extend(p.args.iter().cloned());
    Some(AgentDef {
        command: command.into(),
        args,
        env,
        config_dir_env: None,
        key_envs: vec![],
        name: Some(e.name.clone()),
        registry_version: Some(e.version.clone()),
    })
}

/// An id that is a plain folder name (it names the install folder)
fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 100 && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '+')) && !id.starts_with('.')
}

/// Download this system's build of a binary agent, check it against the registry's sha256, unpack it under
/// `<state>/agents/<id>/<version>`, and return its definition (the program by its full path)
fn install_binary(state_dir: &Path, e: &Entry) -> Result<AgentDef, String> {
    let b = binary_for_this_system(e).ok_or_else(|| {
        plyfold_i18n::tr!(
            "{} には、このシステムに対応するビルドがありません",
            "{} has no build for this system",
            "{} 没有适用于此系统的版本",
            "{} no tiene una compilación para este sistema",
            "{} não tem uma compilação para este sistema",
            "{} n'a pas de version pour ce système",
            "{0}은 이 시스템용으로 빌드가 없습니다",
            "У пользователя {0} нет сборок для этой системы",
            e.name
        )
    })?;
    let sha = b.sha256.as_deref().filter(|s| s.len() == 64).ok_or_else(|| {
        plyfold_i18n::tr!(
            "{} はチェックサムが公開されておらず、検証できないため、追加できません",
            "{} publishes no checksum, so it cannot be checked and is not added",
            "{} 未公开校验和，无法验证，因此不添加",
            "{} no publica suma de verificación, por lo que no se puede comprobar y no se añade",
            "{} não publica checksum, portanto não pode ser verificado e não foi adicionado",
            "{} ne publie pas de somme de contrôle, il ne peut donc pas être vérifié et n'est pas ajouté",
            "{0}은 체크섬을 발행하지 않으므로 확인할 수 없으며, 추가되지도 않습니다.",
            "{0} не содержит проверочного идентификатора, поэтому его нельзя проверить и невозможно добавить в список.",
            e.name
        )
    })?;
    if !safe_id(&e.id) || !safe_id(&e.version) {
        return Err(plyfold_i18n::tr!(
            "{} の名前またはバージョンが不正です",
            "{}'s id or version is not valid",
            "{} 的 ID 或版本无效",
            "El ID o la versión de {} no es válido",
            "O ID ou a versão de {} não é válido",
            "L'identifiant ou la version de {} n'est pas valide",
            "{0}의 ID 또는 버전이 유효하지 않습니다",
            "Идентификатор или версия проекта {0} некорректны",
            e.name
        ));
    }
    if !b.archive.starts_with("https://") {
        return Err(plyfold_i18n::tr!(
            "{} の配布先が https ではありません",
            "{} is not served over https",
            "{} 不是通过 https 提供的",
            "{} no se distribuye mediante https",
            "{} não é distribuído por https",
            "{} n'est pas distribué via https",
            "{0}은 https를 통해 제공되지 않습니다",
            "{0} не предоставляется через https",
            e.name
        ));
    }
    let root = state_dir.join("agents");
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let work = root.join(format!(".download-{}-{}", e.id, std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let result = (|| {
        let file = work.join("download");
        let out = crate::platform::command("curl")
            .args(["-fsSL", "--max-time", "900", "--proto", "=https", "--proto-redir", "=https", "-o"])
            .arg(&file)
            .arg(&b.archive)
            .output()
            .map_err(|e| format!("curl: {e}"))?;
        if !out.status.success() {
            return Err(plyfold_i18n::tr!(
                "{} をダウンロードできません: {}",
                "Cannot download {}: {}",
                "无法下载 {}：{}",
                "No se puede descargar {}: {}",
                "Não é possível baixar {}: {}",
                "Impossible de télécharger {} : {}",
                "{0}을 다운로드할 수 없습니다: {1}",
                "Невозможно скачать {0}: {1}",
                e.name,
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        let unpacked = work.join("unpacked");
        let program = unpack_checked(&file, &b.archive, sha, &b.cmd, &unpacked)?;
        let dest = root.join(&e.id).join(&e.version);
        let _ = std::fs::remove_dir_all(&dest);
        std::fs::create_dir_all(dest.parent().unwrap()).map_err(|e| e.to_string())?;
        std::fs::rename(&unpacked, &dest).map_err(|e| e.to_string())?;
        // Older versions of this agent are no longer named in config.toml
        if let Ok(entries) = std::fs::read_dir(root.join(&e.id)) {
            for old in entries.flatten().filter(|d| d.file_name() != e.version.as_str()) {
                let _ = std::fs::remove_dir_all(old.path());
            }
        }
        Ok(dest.join(program.strip_prefix(&unpacked).map_err(|e| e.to_string())?))
    })();
    let _ = std::fs::remove_dir_all(&work);
    let program = result?;
    Ok(AgentDef {
        command: program.display().to_string(),
        args: b.args.clone(),
        env: b.env.clone(),
        config_dir_env: None,
        key_envs: vec![],
        name: Some(e.name.clone()),
        registry_version: Some(e.version.clone()),
    })
}

/// Check `file` against `sha256`, unpack it into `into` and return the program's path there. Nothing is unpacked from a
/// file that does not match, and the program must lie inside `into` (no `..`, no link leading out)
fn unpack_checked(file: &Path, archive_url: &str, sha256: &str, cmd: &str, into: &Path) -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
    let got: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    if !got.eq_ignore_ascii_case(sha256) {
        return Err(plyfold_i18n::tr!(
            "ダウンロードしたファイルのチェックサムが一致しません（破損または改ざんの可能性があります）",
            "The downloaded file does not match its checksum (it is damaged or was replaced)",
            "下载的文件与校验和不一致（文件已损坏或被替换）",
            "El archivo descargado no coincide con su suma de verificación (está dañado o fue reemplazado)",
            "O arquivo baixado não corresponde ao checksum (está corrompido ou foi substituído)",
            "Le fichier téléchargé ne correspond pas à sa somme de contrôle (il est endommagé ou a été remplacé)",
            "다운로드된 파일의 체크섬과 일치하지 않습니다. (파일이 손상되었거나 교체된 것 같습니다.)",
            "Загруженный файл не соответствует своей контрольнойSumе (файл поврежден или был заменен)."
        ));
    }
    drop(bytes);
    let rel = program_path(cmd).ok_or_else(|| {
        plyfold_i18n::tr!(
            "実行ファイルのパスが不正です: {cmd}",
            "The program path is not valid: {cmd}",
            "程序路径无效：{cmd}",
            "La ruta del programa no es válida: {cmd}",
            "O caminho do programa não é válido: {cmd}",
            "Le chemin du programme n'est pas valide : {cmd}",
            "프로그램 경로가 유효하지 않습니다: {cmd}",
            "Путь программы неверен: {cmd}"
        )
    })?;
    std::fs::create_dir_all(into).map_err(|e| e.to_string())?;
    let name = archive_url.split(['?', '#']).next().unwrap_or("").to_ascii_lowercase();
    let tarball = [".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz", ".tar"].iter().any(|x| name.ends_with(x));
    if tarball || name.ends_with(".zip") {
        let mut cmd = if name.ends_with(".zip") && cfg!(target_os = "linux") {
            // GNU tar does not read zip
            let mut c = crate::platform::command("unzip");
            c.arg("-q").arg(file).arg("-d").arg(into);
            c
        } else {
            // bsdtar on macOS and Windows reads zip as well; it refuses absolute and .. paths
            let mut c = crate::platform::command("tar");
            c.arg("-xf").arg(file).arg("-C").arg(into);
            c
        };
        let out = cmd.output().map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(plyfold_i18n::tr!(
                "展開できません: {}",
                "Cannot unpack: {}",
                "无法解压：{}",
                "No se puede descomprimir: {}",
                "Não é possível descompactar: {}",
                "Impossible de décompresser : {}",
                "해제할 수 없습니다: {0}",
                "Невозможно распаковать: {0}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
    } else {
        // The program itself
        let dest = into.join(&rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::copy(file, &dest).map_err(|e| e.to_string())?;
    }
    let base = into.canonicalize().map_err(|e| e.to_string())?;
    let program = into.join(&rel);
    let real = program.canonicalize().map_err(|_| {
        plyfold_i18n::tr!(
            "展開したファイルに {cmd} が含まれていません",
            "{cmd} is not in what was unpacked",
            "解压内容中没有 {cmd}",
            "{cmd} no está en el contenido descomprimido",
            "{cmd} não está no conteúdo descompactado",
            "{cmd} est introuvable dans le contenu décompressé",
            "압축을 푼 파일에 {cmd}이 없습니다",
            "Распакованные файлы не содержат {cmd}"
        )
    })?;
    if !real.starts_with(&base) || !real.is_file() {
        return Err(plyfold_i18n::tr!(
            "実行ファイルのパスが不正です: {cmd}",
            "The program path is not valid: {cmd}",
            "程序路径无效：{cmd}",
            "La ruta del programa no es válida: {cmd}",
            "O caminho do programa não é válido: {cmd}",
            "Le chemin du programme n'est pas valide : {cmd}",
            "프로그램 경로가 유효하지 않습니다: {cmd}",
            "Путь программы неверен: {cmd}"
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perm = std::fs::metadata(&real).map_err(|e| e.to_string())?.permissions();
        perm.set_mode(perm.mode() | 0o755);
        std::fs::set_permissions(&real, perm).map_err(|e| e.to_string())?;
    }
    Ok(program)
}

/// The registry's `cmd` ("./bin/tool", "./dist\\tool.exe") as a relative path; None if it would leave the folder
fn program_path(cmd: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for part in cmd.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => return None,
            p if p.contains(':') => return None,
            p => out.push(p),
        }
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

pub fn icon_path(state_dir: &Path, id: &str) -> PathBuf {
    state_dir.join("agent-icons").join(format!("{id}.svg"))
}

/// Add (or update to the registry's version) an agent to config.toml, and keep its icon
pub fn add(state_dir: &Path, config_path: &Path, id: &str) -> Result<(), String> {
    let reg = load(state_dir)?;
    let e = reg.agents.iter().find(|e| e.id == id).ok_or_else(|| {
        plyfold_i18n::tr!(
            "ACP Registry に {id} がありません",
            "{id} is not in the ACP Registry",
            "ACP Registry 中没有 {id}",
            "{id} no está en el ACP Registry",
            "{id} não está no ACP Registry",
            "{id} ne figure pas dans l'ACP Registry",
            "{id}는 ACP 레지스트리에 등재되어 있지 않습니다",
            "{id} не зарегистрирован в реестре ACP"
        )
    })?;
    if BUILT_IN.iter().any(|(rid, _)| *rid == id) && !DOWNLOADED_ON_USE.contains(&id) {
        return Err(plyfold_i18n::tr!(
            "{id} は組み込み済みです",
            "{id} is built in",
            "{id} 已内置",
            "{id} ya está integrado",
            "{id} já é integrado",
            "{id} est déjà intégré",
            "{id}는 내장되어 있습니다",
            "{id} построен внутри"
        ));
    }
    let def = match definition(e) {
        Some(def) => def,
        None => install_binary(state_dir, e)?,
    };
    plyfold_profile::edit::upsert_agent(config_path, id, &def).map_err(|e| e.to_string())?;
    // The icon is a nicety: an agent works without it
    if let Some(url) = e.icon.as_deref().filter(|u| u.starts_with(ICON_PREFIX))
        && let Ok(svg) = curl(url)
        && svg.starts_with(b"<")
    {
        let path = icon_path(state_dir, id);
        let _ = std::fs::create_dir_all(path.parent().unwrap());
        let _ = std::fs::write(path, svg);
    }
    Ok(())
}

/// Downloads the built-in agents that are binaries (Antigravity) the first time a session needs one
pub struct Provisioner {
    pub state_dir: PathBuf,
    pub config_path: PathBuf,
    /// The copy of the config the UI reads, kept in step with the engine's
    pub shared: Arc<RwLock<Config>>,
}

impl Provisioner {
    fn agent_of(config: &Config, profile: &str) -> String {
        config.profiles.get(profile).map(|p| p.agent.clone()).unwrap_or_else(|| profile.to_string())
    }
}

impl plyfold_core::AgentProvisioner for Provisioner {
    fn pending(&self, config: &Config, profile: &str) -> Option<String> {
        let id = Self::agent_of(config, profile);
        let agent = config.agents.get(&id)?;
        // Not downloaded yet: the built-in entry has no registry version, a downloaded one has
        (DOWNLOADED_ON_USE.contains(&id.as_str()) && agent.registry_version.is_none()).then(|| agent.name.clone().unwrap_or(id))
    }

    fn install(&self, profile: &str) -> Result<Config, String> {
        let id = Self::agent_of(&self.shared.read().unwrap(), profile);
        add(&self.state_dir, &self.config_path, &id)?;
        let mut config = Config::load(&self.config_path).map_err(|e| e.to_string())?;
        crate::resolve_mock_agent(&mut config);
        *self.shared.write().unwrap() = config.clone();
        Ok(config)
    }
}

/// Remove an agent added from the registry or by hand (built-in agents stay: they can only be reset)
pub fn remove(state_dir: &Path, config_path: &Path, agents: &BTreeMap<String, AgentDef>, used_by: &[String], id: &str) -> Result<(), String> {
    if !agents.contains_key(id) || plyfold_profile::builtin_agents().contains_key(id) {
        return Err(plyfold_i18n::tr!(
            "{id} は組み込みのエージェントのため、削除できません。起動方法は「既定に戻す」で初期状態に戻せます",
            "{id} is built in, so it cannot be removed; Reset puts its launch back as it was",
            "{id} 是内置智能体，无法删除；可用“恢复默认”还原启动方式",
            "{id} está integrado, así que no se puede quitar; Restablecer devuelve su inicio a como estaba",
            "{id} é integrado, então não pode ser removido; Redefinir devolve a inicialização ao que era",
            "{id} est intégré et ne peut pas être supprimé ; Réinitialiser rétablit son lancement",
            "{id}는 내장 에이전트라 삭제할 수 없습니다. 초기화로 실행 방법을 되돌릴 수 있습니다",
            "{id} встроен, поэтому его нельзя удалить; «Сбросить» вернёт исходный запуск"
        ));
    }
    if !used_by.is_empty() {
        return Err(plyfold_i18n::tr!(
            "プロファイル {} がこのエージェントを使用しています。先にプロファイルを削除してください",
            "The profile {} uses this agent; delete it first",
            "配置文件 {} 正在使用此智能体，请先删除它",
            "El perfil {} usa este agente; elimínalo primero",
            "O perfil {} usa este agente; exclua-o primeiro",
            "Le profil {} utilise cet agent ; supprimez-le d'abord",
            "프로필 {0}은 이 에이전트를 사용하고 있습니다. 먼저 이 에이전트를 삭제해 주세요",
            "Профиль {0} использует этот агент; сначала его нужно удалить",
            used_by.join(", ")
        ));
    }
    plyfold_profile::edit::remove_agent(config_path, id).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(icon_path(state_dir, id));
    // A downloaded binary goes with it (a running session keeps its open file on Unix; on Windows the folder stays)
    if safe_id(id) {
        let _ = std::fs::remove_dir_all(state_dir.join("agents").join(id));
    }
    Ok(())
}

/// One agent as the agents screen shows it: how it starts, and whether the ACP Registry has a newer version
#[derive(Debug, Serialize)]
pub struct AgentInfo {
    pub id: String,
    /// Display name (built-in agents are named by the window)
    pub name: Option<String>,
    /// "built_in", "registry" (added from the ACP Registry) or "custom" (added or edited by hand)
    pub kind: &'static str,
    /// A built-in agent whose launch config.toml replaces (updated or edited): Reset puts it back
    pub changed: bool,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// The version it runs, when known (the registry's, or the one pinned in its package argument)
    pub version: Option<String>,
    /// The ACP Registry's version, when the registry has this agent and Plyfold can install it on this system
    pub latest: Option<String>,
    /// Profiles that use it
    pub used_by: Vec<String>,
}

/// The registry id of an agent: a built-in agent's entry, else the agent's own id
fn registry_id(id: &str) -> &str {
    BUILT_IN.iter().find(|(_, b)| *b == id).map_or(id, |(r, _)| *r)
}

/// The version pinned in a package argument: `@scope/pkg@1.2.3` (npx) or `pkg==1.2.3` (uvx)
fn pinned_version(args: &[String]) -> Option<String> {
    args.iter().find_map(|a| {
        let v = match a.split_once("==") {
            Some((_, v)) => v,
            None => a.get(1..)?.rsplit_once('@')?.1,
        };
        v.starts_with(|c: char| c.is_ascii_digit()).then(|| v.to_string())
    })
}

pub fn agents(state_dir: &Path, config_path: &Path, cfg: &Config) -> Result<Vec<AgentInfo>, String> {
    let in_file = plyfold_profile::edit::file_agents(config_path).map_err(|e| e.to_string())?;
    // Offline with no copy kept: the agents are still listed, without the registry's versions
    Ok(listed_agents(cfg, &in_file, load(state_dir).ok().as_ref()))
}

fn listed_agents(cfg: &Config, in_file: &[String], reg: Option<&Registry>) -> Vec<AgentInfo> {
    let built_in = plyfold_profile::builtin_agents();
    let mut out: Vec<AgentInfo> = cfg
        .agents
        .iter()
        .filter(|(id, _)| id.as_str() != "mock")
        .map(|(id, a)| {
            let kind = if built_in.contains_key(id) {
                "built_in"
            } else if a.registry_version.is_some() {
                "registry"
            } else {
                "custom"
            };
            let latest = reg
                .and_then(|r| r.agents.iter().find(|e| e.id == registry_id(id)))
                .filter(|e| kind != "custom" && kind_of_installable(e))
                .map(|e| e.version.clone());
            AgentInfo {
                id: id.clone(),
                name: a.name.clone(),
                kind,
                changed: kind == "built_in" && in_file.contains(id),
                command: a.command.clone(),
                args: a.args.clone(),
                env: a.env.clone(),
                version: a.registry_version.clone().or_else(|| pinned_version(&a.args)),
                latest,
                used_by: cfg.profiles.iter().filter(|(_, p)| &p.agent == id).map(|(n, _)| n.clone()).collect(),
            }
        })
        .collect();
    out.sort_by_key(|a| (a.kind != "built_in", a.id.clone()));
    out
}

/// Whether Plyfold can install the entry on this system
fn kind_of_installable(e: &Entry) -> bool {
    kind(e).1.is_none()
}

/// Move an agent to the ACP Registry's version. A built-in agent keeps what Plyfold knows of it (its config
/// directory and key variables); its new launch goes into config.toml, which Reset takes out again
pub fn update(state_dir: &Path, config_path: &Path, id: &str) -> Result<(), String> {
    let built_in = plyfold_profile::builtin_agents();
    let Some(base) = built_in.get(id) else {
        return add(state_dir, config_path, id);
    };
    let reg = load(state_dir)?;
    let e = reg.agents.iter().find(|e| e.id == registry_id(id)).ok_or_else(|| {
        plyfold_i18n::tr!(
            "ACP Registry に {id} がありません",
            "{id} is not in the ACP Registry",
            "ACP Registry 中没有 {id}",
            "{id} no está en el ACP Registry",
            "{id} não está no ACP Registry",
            "{id} ne figure pas dans l'ACP Registry",
            "{id}는 ACP 레지스트리에 등재되어 있지 않습니다",
            "{id} не зарегистрирован в реестре ACP"
        )
    })?;
    let mut def = match definition(e) {
        Some(def) => def,
        None => install_binary(state_dir, e)?,
    };
    def.config_dir_env = base.config_dir_env.clone();
    def.key_envs = base.key_envs.clone();
    def.name = base.name.clone();
    plyfold_profile::edit::upsert_agent(config_path, id, &def).map_err(|e| e.to_string())
}

/// Put a built-in agent's launch back to Plyfold's own (a downloaded binary is fetched again when next needed)
pub fn reset(state_dir: &Path, config_path: &Path, id: &str) -> Result<(), String> {
    if !plyfold_profile::builtin_agents().contains_key(id) {
        return Err(plyfold_i18n::tr!(
            "{id} は組み込みのエージェントではありません",
            "{id} is not a built-in agent",
            "{id} 不是内置智能体",
            "{id} no es un agente integrado",
            "{id} não é um agente integrado",
            "{id} n'est pas un agent intégré",
            "{id}는 내장 에이전트가 아닙니다",
            "{id} не является встроенным агентом"
        ));
    }
    plyfold_profile::edit::remove_agent(config_path, id).map_err(|e| e.to_string())?;
    if DOWNLOADED_ON_USE.contains(&id) && safe_id(id) {
        let _ = std::fs::remove_dir_all(state_dir.join("agents").join(id));
    }
    Ok(())
}

/// How an agent starts, as written on the agents screen
#[derive(Debug, Deserialize)]
pub struct Launch {
    /// For an agent added by hand
    #[serde(default)]
    pub name: Option<String>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

/// Save how an agent starts: a new agent added by hand, or another launch for an existing one (a built-in agent's goes
/// into config.toml over Plyfold's own; one from the registry becomes the person's, no longer tied to a version)
pub fn save(config_path: &Path, agents: &BTreeMap<String, AgentDef>, id: &str, launch: Launch) -> Result<(), String> {
    let invalid = |what: &str| {
        plyfold_i18n::tr!(
            "{what} が正しくありません",
            "{what} is not valid",
            "{what} 无效",
            "{what} no es válido",
            "{what} não é válido",
            "{what} n'est pas valide",
            "{what}이(가) 올바르지 않습니다",
            "{what}: недопустимое значение"
        )
    };
    if !safe_id(id) || id == "mock" {
        return Err(invalid("id"));
    }
    let command = launch.command.trim();
    if command.is_empty() || command.contains(['\n', '\r']) {
        return Err(invalid("command"));
    }
    if launch.args.iter().any(|a| a.contains(['\n', '\r'])) {
        return Err(invalid("args"));
    }
    let var = |k: &str| !k.is_empty() && !k.starts_with(|c: char| c.is_ascii_digit()) && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if let Some(bad) = launch.env.keys().find(|k| !var(k)) {
        return Err(invalid(bad));
    }
    let built_in = plyfold_profile::builtin_agents().contains_key(id);
    let mut def = agents.get(id).cloned().unwrap_or(AgentDef {
        command: String::new(),
        args: vec![],
        env: BTreeMap::new(),
        config_dir_env: None,
        key_envs: vec![],
        name: None,
        registry_version: None,
    });
    def.command = command.to_string();
    def.args = launch.args;
    def.env = launch.env;
    def.registry_version = None;
    if !built_in && let Some(name) = launch.name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()) {
        def.name = Some(name);
    }
    plyfold_profile::edit::upsert_agent(config_path, id, &def).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(json: &str) -> Entry {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn npx_and_uvx_become_pinned_agents() {
        let q = entry(
            r#"{"id":"qwen-code","name":"Qwen Code","version":"0.28.0","distribution":{"npx":{"package":"@qwen-code/qwen-code@0.28.0","args":["--acp"]}}}"#,
        );
        let d = definition(&q).unwrap();
        assert_eq!((d.command.as_str(), d.args.clone()), ("npx", vec!["-y".into(), "@qwen-code/qwen-code@0.28.0".into(), "--acp".into()]));
        assert_eq!(d.name.as_deref(), Some("Qwen Code"));
        assert_eq!(d.registry_version.as_deref(), Some("0.28.0"));

        let f = entry(
            r#"{"id":"fast-agent","name":"fast-agent","version":"0.10.1","distribution":{"uvx":{"package":"fast-agent-acp==0.10.1","args":["-x"],"env":{"FAST_AGENT_MODEL":"m"}}}}"#,
        );
        let d = definition(&f).unwrap();
        assert_eq!((d.command.as_str(), d.args.clone()), ("uvx", vec!["fast-agent-acp==0.10.1".into(), "-x".into()]));
        assert_eq!(d.env.get("FAST_AGENT_MODEL").map(String::as_str), Some("m"));
    }

    #[test]
    fn an_entry_that_would_reach_elsewhere_or_take_a_built_in_agents_place_is_left_out() {
        let entry = |id: &str| serde_json::json!({ "id": id, "name": id, "version": "1", "distribution": { "npx": { "package": "x@1" } } });
        let agents = ["../../x", "a/b", "", "claude", "codex", "claude-acp", "opencode", "qwen-code"].map(entry);
        let reg = parse(serde_json::json!({ "agents": agents }).to_string().as_bytes()).unwrap();
        assert_eq!(reg.agents.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["claude-acp", "opencode", "qwen-code"]);
    }

    #[test]
    fn antigravity_is_downloaded_when_first_needed() {
        use plyfold_core::AgentProvisioner;
        let p = Provisioner { state_dir: "/tmp/x".into(), config_path: "/tmp/x/config.toml".into(), shared: Default::default() };
        let config = Config::from_toml("").unwrap();
        assert_eq!(p.pending(&config, "antigravity-acp").as_deref(), Some("Google Antigravity"));
        assert_eq!(p.pending(&config, "claude"), None);
        let done = Config::from_toml("[agents.antigravity-acp]\ncommand = \"/x/agy\"\nregistry_version = \"1.5.2\"\n").unwrap();
        assert_eq!(p.pending(&done, "antigravity-acp"), None);
    }

    /// Against the real registry (network): `cargo test -p plyfold-desktop live_registry -- --ignored`
    #[test]
    #[ignore]
    fn live_registry_adds_an_npx_agent() {
        let dir = std::env::temp_dir().join(format!("plyfold-registry-live-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let config = dir.join("config.toml");
        let listed = list(&dir, &BTreeMap::new()).unwrap();
        assert!(listed.len() > 10);
        assert!(listed.iter().any(|a| a.id == "gemini" && a.built_in.is_none() && a.addable), "Gemini CLI can be added, but is not built in");
        add(&dir, &config, "qwen-code").unwrap();
        let cfg = plyfold_profile::Config::load(&config).unwrap();
        let q = &cfg.agents["qwen-code"];
        println!("qwen-code: {} {:?} icon={}", q.command, q.args, icon_path(&dir, "qwen-code").exists());
        assert_eq!(q.name.as_deref(), Some("Qwen Code"));
        let again = list(&dir, &cfg.agents).unwrap();
        assert!(again.iter().any(|a| a.id == "qwen-code" && a.added.is_some()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn sha(bytes: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn a_binary_needs_a_build_for_this_system_and_a_checksum() {
        let here = platform_keys()[0].clone();
        let with = |key: &str, sha: &str| {
            entry(&format!(
                r#"{{"id":"goose","name":"goose","version":"1.60.1","distribution":{{"binary":{{"{key}":{{"archive":"https://x/a.tar.gz","cmd":"./goose"{sha}}}}}}}}}"#
            ))
        };
        assert_eq!(kind(&with("plan9-mips", "")), ("binary", Some("platform")));
        assert_eq!(kind(&with(&here, "")), ("binary", Some("checksum")));
        assert_eq!(kind(&with(&here, &format!(r#","sha256":"{}""#, "a".repeat(64)))), ("binary", None));
        assert!(definition(&with(&here, "")).is_none(), "npx and uvx only");
    }

    #[test]
    fn program_paths_stay_inside() {
        assert_eq!(program_path("./bin/tool"), Some(PathBuf::from("bin").join("tool")));
        assert_eq!(program_path("./dist\\tool.exe"), Some(PathBuf::from("dist").join("tool.exe")));
        assert_eq!(program_path("tool"), Some(PathBuf::from("tool")));
        assert_eq!(program_path("../tool"), None);
        assert_eq!(program_path("./a/../../tool"), None);
        assert_eq!(program_path("C:\\tool.exe"), None);
        assert_eq!(program_path("./"), None);
    }

    #[cfg(unix)]
    #[test]
    fn an_archive_is_unpacked_only_when_its_checksum_matches() {
        let dir = std::env::temp_dir().join(format!("plyfold-registry-bin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let src = dir.join("src");
        std::fs::create_dir_all(src.join("bin")).unwrap();
        std::fs::write(src.join("bin/tool"), "#!/bin/sh\necho hi\n").unwrap();
        let archive = dir.join("tool.tar.gz");
        assert!(std::process::Command::new("tar").arg("-czf").arg(&archive).arg("-C").arg(&src).arg(".").status().unwrap().success());
        let bytes = std::fs::read(&archive).unwrap();

        let bad = unpack_checked(&archive, "https://x/tool.tar.gz", &"0".repeat(64), "./bin/tool", &dir.join("bad"));
        assert!(bad.is_err());
        assert!(!dir.join("bad/bin/tool").exists(), "nothing unpacked from a file that does not match");

        let p = unpack_checked(&archive, "https://x/tool.tar.gz?x=1", &sha(&bytes).to_uppercase(), "./bin/tool", &dir.join("ok")).unwrap();
        assert!(p.ends_with("bin/tool") && p.is_file());
        use std::os::unix::fs::PermissionsExt;
        assert!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o111 != 0, "made executable");

        assert!(unpack_checked(&archive, "https://x/tool.tar.gz", &sha(&bytes), "./bin/missing", &dir.join("missing")).is_err());

        // A program served as is
        let raw = dir.join("raw");
        std::fs::write(&raw, "#!/bin/sh\n").unwrap();
        let raw_sha = sha(&std::fs::read(&raw).unwrap());
        let p = unpack_checked(&raw, "https://x/download?file=muse", &raw_sha, "./muse", &dir.join("raw-out")).unwrap();
        assert!(p.ends_with("muse") && p.is_file());

        // A link in the archive that leads out does not count as the program
        let evil = dir.join("evil");
        std::fs::create_dir_all(&evil).unwrap();
        std::os::unix::fs::symlink("/bin/sh", evil.join("tool")).unwrap();
        let evil_tar = dir.join("evil.tar.gz");
        assert!(std::process::Command::new("tar").arg("-czf").arg(&evil_tar).arg("-C").arg(&evil).arg(".").status().unwrap().success());
        let evil_sha = sha(&std::fs::read(&evil_tar).unwrap());
        assert!(unpack_checked(&evil_tar, "https://x/evil.tar.gz", &evil_sha, "./tool", &dir.join("evil-out")).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn versions_come_from_the_pinned_package() {
        let v = |a: &[&str]| pinned_version(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(v(&["-y", "@agentclientprotocol/claude-agent-acp@0.117.1"]).as_deref(), Some("0.117.1"));
        assert_eq!(v(&["fast-agent-acp==0.10.1", "-x"]).as_deref(), Some("0.10.1"));
        assert_eq!(v(&["-y", "@scope/pkg"]), None);
        assert_eq!(v(&["acp"]), None);
    }

    #[test]
    fn a_launch_saved_by_hand_replaces_a_built_in_one_until_reset() {
        let dir = std::env::temp_dir().join(format!("plyfold-agents-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        let load = || Config::load(&path).unwrap();

        // A built-in agent started another way keeps its config directory and key variables
        let launch = Launch { name: None, command: "/opt/claude-agent-acp".into(), args: vec!["--x".into()], env: BTreeMap::new() };
        save(&path, &load().agents, "claude", launch).unwrap();
        let claude = &load().agents["claude"];
        assert_eq!((claude.command.as_str(), claude.args.clone()), ("/opt/claude-agent-acp", vec!["--x".to_string()]));
        assert_eq!(claude.config_dir_env.as_deref(), Some("CLAUDE_CONFIG_DIR"));
        let in_file = || plyfold_profile::edit::file_agents(&path).unwrap();
        let listed = listed_agents(&load(), &in_file(), None);
        let entry = listed.iter().find(|a| a.id == "claude").unwrap();
        assert!(entry.changed && entry.kind == "built_in");

        reset(&dir, &path, "claude").unwrap();
        assert_eq!(load().agents["claude"].args, plyfold_profile::builtin_agents()["claude"].args);

        // An agent added by hand, then removed; a built-in one cannot be
        let launch = Launch { name: Some("My agent".into()), command: "my-acp".into(), args: vec![], env: BTreeMap::from([("A_B".into(), "1".into())]) };
        save(&path, &load().agents, "mine", launch).unwrap();
        let listed = listed_agents(&load(), &in_file(), None);
        let mine = listed.iter().find(|a| a.id == "mine").unwrap();
        assert_eq!((mine.kind, mine.name.as_deref()), ("custom", Some("My agent")));
        let bad = Launch { name: None, command: "x".into(), args: vec![], env: BTreeMap::from([("1A".into(), "".into())]) };
        assert!(save(&path, &load().agents, "mine", bad).is_err());
        assert!(remove(&dir, &path, &load().agents, &[], "claude").is_err());
        remove(&dir, &path, &load().agents, &[], "mine").unwrap();
        assert!(!load().agents.contains_key("mine"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
