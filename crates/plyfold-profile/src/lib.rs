//! Profile = agent (CLI) × credentials × config directory
//!
//! Multiple keys per CLI is a core premise. With separate profiles:
//! - keys are read from the keychain and passed as env vars only at launch
//! - key-related env vars from the parent process are not inherited (so they never mix)
//! - with `isolate`, the CLI gets a config directory of its own (the usual config is left untouched)

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use plyfold_acp::SpawnSpec;
use plyfold_acp::schema::{McpServer, McpServerHttp, McpServerSse, McpServerStdio};
use serde::{Deserialize, Serialize};

pub mod edit;
pub mod secrets;

pub use secrets::{KeychainStore, MemoryStore, SecretStore};

#[derive(Debug, thiserror::Error)]
pub enum ProfileError {
    #[error("{}", plyfold_i18n::tr!(
        "'{}' はプロファイルにもエージェントにもありません",
        "'{}' is neither a profile nor an agent",
        "'{}' 既不是配置，也不是代理",
        "'{}' no es ni un perfil ni un agente",
        "'{}' não é nem um perfil nem um agente",
        "'{}' n'est ni un profil ni un agent",
        .0
    ))]
    UnknownTarget(String),
    #[error("{}", plyfold_i18n::tr!(
        "プロファイル '{}' のエージェント '{}' が定義されていません",
        "Agent '{1}' for profile '{0}' is not defined",
        "配置 '{}' 的代理 '{}' 未定义",
        "El agente '{1}' para el perfil '{0}' no está definido",
        "O agente '{1}' do perfil '{0}' não está definido",
        "L'agent '{1}' pour le profil '{0}' n'est pas défini",
        .profile,
        .agent
    ))]
    UnknownAgent { profile: String, agent: String },
    #[error("{}", plyfold_i18n::tr!(
        "エージェント '{}' は config_dir_env がないので isolate できません",
        "Agent '{}' has no config_dir_env, so it cannot be isolated",
        "代理 '{}' 没有 config_dir_env，无法 isolate",
        "El agente '{}' no tiene config_dir_env, por lo que no se puede aislar",
        "O agente '{}' não tem config_dir_env, portanto não pode ser isolado",
        "L'agent '{}' n'a pas de config_dir_env et ne peut donc pas être isolé",
        .0
    ))]
    CannotIsolate(String),
    #[error("{}", plyfold_i18n::tr!(
        "{} のパスはプロファイルのディレクトリの中に限ります: {}",
        "{} paths must stay inside the profile directory: {}",
        "{} 的路径必须位于配置目录内：{}",
        "Las rutas de {} deben permanecer dentro del directorio del perfil: {}",
        "Os caminhos de {} devem permanecer dentro do diretório do perfil: {}",
        "Les chemins de {} doivent rester dans le répertoire du profil : {}",
        .0,
        .1
    ))]
    PathEscape(&'static str, String),
    #[error("{}", plyfold_i18n::tr!(
        "キーの取得元 '{}' は不明です（keychain / keychain:<名前>/<変数名> / env:VAR）",
        "Unknown key source '{}' (use keychain / keychain:<name>/<variable> / env:VAR)",
        "未知的密钥来源 '{}'（keychain / keychain:<名称>/<变量名> / env:VAR）",
        "Origen de clave desconocido '{}' (usa keychain / keychain:<nombre>/<variable> / env:VAR)",
        "Origem de chave desconhecida '{}' (use keychain / keychain:<nome>/<variável> / env:VAR)",
        "Source de clé inconnue '{}' (utilisez keychain / keychain:<nom>/<variable> / env:VAR)",
        .0
    ))]
    BadKeySource(String),
    #[error("{}", plyfold_i18n::tr!(
        "秘密の値を取得できません（{}）: {}",
        "Cannot get the secret ({}): {}",
        "无法获取机密值（{}）：{}",
        "No se puede obtener el secreto ({}): {}",
        "Não é possível obter o segredo ({}): {}",
        "Impossible d'obtenir le secret ({}) : {}",
        .account,
        .reason
    ))]
    Secret { account: String, reason: String },
    #[error("{}", plyfold_i18n::tr!(
        "設定ファイルを読めません: {}",
        "Cannot read the config file: {}",
        "无法读取设置文件：{}",
        "No se puede leer el archivo de configuración: {}",
        "Não é possível ler o arquivo de configuração: {}",
        "Impossible de lire le fichier de configuration : {}",
        .0
    ))]
    Io(#[from] std::io::Error),
    #[error("{}", plyfold_i18n::tr!(
        "設定ファイルの形式が不正です: {}",
        "The config file is malformed: {}",
        "设置文件格式无效：{}",
        "El archivo de configuración tiene un formato no válido: {}",
        "O arquivo de configuração está malformado: {}",
        "Le fichier de configuration est mal formé : {}",
        .0
    ))]
    Parse(#[from] toml::de::Error),
    #[error("{0}")]
    Form(String),
}

/// An agent launched over ACP
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentDef {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Env var for the config directory, overridden for separate profiles
    pub config_dir_env: Option<String>,
    /// Env vars not inherited from the parent except in the default profile
    #[serde(default)]
    pub key_envs: Vec<String>,
    /// Name to show (agents added from the ACP Registry; built-in ones are named by the UI)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The ACP Registry version this agent was added at (None: built in or written by hand)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_version: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ProfileDef {
    pub agent: String,
    /// Display name
    pub label: Option<String>,
    #[serde(default)]
    pub isolate: bool,
    /// An existing config directory the CLI uses instead of its usual one (`~/` allowed), e.g. `~/.codex-work`.
    /// Plyfold sets the agent's config-directory variable to it and leaves the directory as the CLI keeps it;
    /// sign in there once with the CLI itself. Takes the place of `isolate`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_dir: Option<String>,
    /// Program to launch instead of the agent's own command (`~/` allowed): a CLI installed elsewhere, or another
    /// version. The agent's arguments still apply unless `args` is set
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// Arguments to launch with instead of the agent's own
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    /// Env var name → source ("keychain" / "keychain:<name>/<var>" / "env:VAR")
    #[serde(default)]
    pub keys: BTreeMap<String, String>,
    /// `{profile_dir}` in a value is replaced with the profile directory
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Files to place in the isolated directory (relative path → contents)
    #[serde(default)]
    pub files: BTreeMap<String, String>,
    /// Symlinks to create in the isolated directory (relative path → target; `~/` allowed).
    /// Login data is shared through links, since copies would conflict on token refresh
    #[serde(default)]
    pub links: BTreeMap<String, String>,
    /// Mode to switch to right after session/new
    pub default_mode: Option<String>,
    /// MCP servers for this profile. Passed on session/new, session/load and session/fork.
    /// Headers and environment values are not stored: both would be secrets, and the agent starts the server itself
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp: Vec<McpServerDef>,
    /// Another profile of the same agent to continue with when this one's key hits a rate or usage limit
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback: Option<String>,
}

/// One MCP server, as written in config.toml. `transport` is `stdio`, `http` or `sse`
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "transport", rename_all = "lowercase")]
pub enum McpServerDef {
    Stdio {
        name: String,
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
    },
    Http {
        name: String,
        url: String,
    },
    Sse {
        name: String,
        url: String,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct DailyLimit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<DailyCostLimit>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DailyCostLimit {
    pub amount: f64,
    pub currency: String,
}

impl DailyLimit {
    pub fn is_empty(&self) -> bool {
        self.tokens.is_none() && self.cost.is_none()
    }

    pub fn validate(&self) -> Result<(), ProfileError> {
        if self.tokens == Some(0)
            || self.cost.as_ref().is_some_and(|cost| {
                !cost.amount.is_finite() || cost.amount <= 0.0 || cost.currency.len() != 3 || !cost.currency.bytes().all(|b| b.is_ascii_uppercase())
            })
        {
            return Err(ProfileError::Form(plyfold_i18n::tr!(
                "トークン上限は正の整数、費用上限は正の金額と USD などの3文字の通貨コードを指定してください",
                "Use a positive whole number for tokens, and a positive amount and a three-letter currency code such as USD for cost",
                "令牌上限须为正整数，费用上限须为正金额并指定 USD 等三字母货币代码",
                "Usa un número entero positivo para los tokens, y un importe positivo con un código de moneda de tres letras como USD para el costo",
                "Use um número inteiro positivo para tokens e um valor positivo com um código de moeda de três letras como USD para o custo",
                "Utilisez un entier positif pour les tokens, ainsi qu'un montant positif et un code de devise à trois lettres tel que USD pour le coût"
            )));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Config {
    #[serde(default)]
    pub agents: BTreeMap<String, AgentDef>,
    #[serde(default)]
    pub profiles: BTreeMap<String, ProfileDef>,
    /// MCP servers passed to every profile. A profile's own server with the same name takes its place
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp: Vec<McpServerDef>,
    /// Local calendar-day limits by profile name, including an agent's default profile.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub daily_limits: BTreeMap<String, DailyLimit>,
}

/// Everything needed for a launch, resolved
#[derive(Debug, Clone)]
pub struct Resolved {
    pub profile: String,
    pub agent: String,
    pub label: String,
    pub spawn: SpawnSpec,
    pub default_mode: Option<String>,
    /// MCP servers from the profile, before capability and path checks
    pub mcp: Vec<McpServerDef>,
    /// Summary of env vars for display (values masked)
    pub env_summary: Vec<String>,
}

pub fn builtin_agents() -> BTreeMap<String, AgentDef> {
    let a = |command: &str, args: &[&str], config_dir_env: Option<&str>, key_envs: &[&str]| AgentDef {
        command: command.into(),
        args: args.iter().map(|s| s.to_string()).collect(),
        env: BTreeMap::new(),
        config_dir_env: config_dir_env.map(str::to_string),
        key_envs: key_envs.iter().map(|s| s.to_string()).collect(),
        name: None,
        registry_version: None,
    };
    BTreeMap::from([
        (
            "claude".into(),
            a(
                "npx",
                &["-y", "@agentclientprotocol/claude-agent-acp@0.107.0"],
                Some("CLAUDE_CONFIG_DIR"),
                &["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"],
            ),
        ),
        ("codex".into(), a("npx", &["-y", "@agentclientprotocol/codex-acp@2.6.0"], Some("CODEX_HOME"), &["OPENAI_API_KEY", "CODEX_API_KEY"])),
        // opencode.json lives at $XDG_CONFIG_HOME/opencode/opencode.json, so the profile directory is the XDG root.
        // XDG_DATA_HOME only moves the data (sessions, log): a profile that sets it still reads the usual
        // ~/.config/opencode and picks up the provider configured there
        ("opencode".into(), a("opencode", &["acp"], Some("XDG_CONFIG_HOME"), &["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"])),
        // A binary from the ACP Registry: the desktop app downloads it the first time it is needed and writes its path to
        // config.toml, which replaces this entry. Until then the name is looked up on PATH
        ("antigravity-acp".into(), AgentDef { name: Some("Google Antigravity".into()), ..a("agy_acp_server", &[], Some("GEMINI_HOME"), &["GEMINI_API_KEY"]) }),
        ("gemini".into(), a("npx", &["-y", "@google/gemini-cli@0.68.0", "--experimental-acp"], None, &["GEMINI_API_KEY", "GOOGLE_API_KEY"])),
    ])
}

/// What Plyfold knows about an agent added from the ACP Registry, which the registry itself does not say: where its
/// config directory is set and which variables carry its keys. Filled in when the definition has neither, so agents added
/// before this was known get it too (a definition that sets either is left as written)
fn known_settings(id: &str, agent: &mut AgentDef) {
    if agent.config_dir_env.is_some() || !agent.key_envs.is_empty() {
        return;
    }
    // Antigravity: GEMINI_HOME holds its settings and sign-in (`$GEMINI_HOME/antigravity-acp/`)
    if id == "antigravity-acp" {
        agent.config_dir_env = Some("GEMINI_HOME".into());
        agent.key_envs = vec!["GEMINI_API_KEY".into()];
    }
}

/// Variables that carry a subscription's sign-in rather than a key billed by use
const SUBSCRIPTION_VARS: [&str; 1] = ["CLAUDE_CODE_OAUTH_TOKEN"];

impl ProfileDef {
    /// Whether Plyfold passes this profile a key billed by use (an API key, or a custom provider's key), as opposed to
    /// the CLI's own sign-in or a subscription token. Only such a profile can be a fallback: moving between
    /// subscriptions when one hits its limit is the kind of use providers' terms forbid
    pub fn uses_key(&self) -> bool {
        self.keys.keys().any(|var| !SUBSCRIPTION_VARS.contains(&var.as_str()))
    }
}

impl Config {
    /// The profile to continue with when `profile`'s key hits a limit: its fallback, if that is another profile of
    /// the same agent that uses a key (see ProfileDef::uses_key)
    pub fn fallback_for(&self, profile: &str) -> Option<String> {
        let def = self.profiles.get(profile)?;
        let to = def.fallback.as_deref().filter(|f| *f != profile)?;
        let target = self.profiles.get(to)?;
        (target.agent == def.agent && target.uses_key()).then(|| to.to_string())
    }

    /// Where an isolated profile's CLI keeps its data (conversations included); None for one that uses the usual
    /// config
    pub fn data_dir_of(&self, profile: &str, state_dir: &Path) -> Option<PathBuf> {
        let def = self.profiles.get(profile)?;
        if let Some(dir) = def.config_dir.as_deref().filter(|d| !d.trim().is_empty()) {
            self.agents.get(&def.agent)?.config_dir_env.as_ref()?;
            return Some(expand_home(dir.trim()));
        }
        let def = Some(def).filter(|p| p.isolate)?;
        let name = safe_rel("profile", profile).ok().filter(|n| n.components().count() == 1)?;
        self.agents.get(&def.agent)?.config_dir_env.as_ref()?;
        Some(state_dir.join("profiles").join(name))
    }

    /// Layers the file's contents over the built-in agent definitions
    pub fn from_toml(text: &str) -> Result<Self, ProfileError> {
        let file: Config = toml::from_str(text)?;
        for limit in file.daily_limits.values() {
            limit.validate()?;
        }
        let mut cfg = Config { agents: builtin_agents(), profiles: file.profiles, mcp: file.mcp, daily_limits: file.daily_limits };
        cfg.agents.extend(file.agents);
        for (id, agent) in cfg.agents.iter_mut() {
            known_settings(id, agent);
        }
        Ok(cfg)
    }

    /// Without a file, only the built-in definitions are used
    pub fn load(path: &Path) -> Result<Self, ProfileError> {
        match std::fs::read_to_string(path) {
            Ok(text) => Self::from_toml(&text),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self::from_toml(""),
            Err(e) => Err(e.into()),
        }
    }

    /// `target` is a profile or agent name (an agent name means the default profile, which overrides nothing)
    pub fn resolve(&self, target: &str, state_dir: &Path, cwd: &Path, secrets: &dyn SecretStore) -> Result<Resolved, ProfileError> {
        let profile = match self.profiles.get(target) {
            Some(p) => p.clone(),
            None if self.agents.contains_key(target) => ProfileDef { agent: target.into(), ..Default::default() },
            None => return Err(ProfileError::UnknownTarget(target.into())),
        };
        let agent = self.agents.get(&profile.agent).ok_or_else(|| ProfileError::UnknownAgent { profile: target.into(), agent: profile.agent.clone() })?;

        let config_dir = profile.config_dir.as_deref().map(str::trim).filter(|d| !d.is_empty());
        let is_default = config_dir.is_none() && profile.keys.is_empty() && !profile.isolate && profile.files.is_empty() && profile.links.is_empty();
        let mut env_set: Vec<(String, String)> = agent.env.clone().into_iter().collect();
        let env_remove = if is_default { Vec::new() } else { agent.key_envs.clone() };
        let mut env_summary = Vec::new();
        let mut secret_values = Vec::new();

        // A name from a hand-written config.toml is a folder name here: one plain component, as the UI allows
        let name = safe_rel("profile", target)?;
        if name.components().count() != 1 {
            return Err(ProfileError::PathEscape("profile", target.into()));
        }
        let profile_dir = state_dir.join("profiles").join(name);
        if let Some(dir) = config_dir {
            let var = agent.config_dir_env.as_ref().ok_or_else(|| ProfileError::CannotIsolate(profile.agent.clone()))?;
            let dir = expand_home(dir);
            if !dir.is_absolute() {
                return Err(ProfileError::Form(plyfold_i18n::tr!(
                    "設定ディレクトリは絶対パスか ~/ で始めてください",
                    "The config directory must be an absolute path or start with ~/",
                    "设置目录必须是绝对路径或以 ~/ 开头",
                    "El directorio de configuración debe ser una ruta absoluta o empezar con ~/",
                    "O diretório de configuração deve ser um caminho absoluto ou começar com ~/",
                    "Le répertoire de configuration doit être un chemin absolu ou commencer par ~/"
                )));
            }
            env_summary.push(format!("{var}={}", dir.display()));
            env_set.push((var.clone(), dir.display().to_string()));
        } else if profile.isolate {
            let var = agent.config_dir_env.as_ref().ok_or_else(|| ProfileError::CannotIsolate(profile.agent.clone()))?;
            std::fs::create_dir_all(&profile_dir)?;
            for (rel, content) in &profile.files {
                let rel_path = safe_rel("files", rel)?;
                // Never through a link (one an earlier run's "links" made, say): the file would land outside
                if through_link(&profile_dir, &rel_path) {
                    return Err(ProfileError::PathEscape("files", rel.clone()));
                }
                let p = profile_dir.join(rel_path);
                if let Some(parent) = p.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(p, content)?;
            }
            for (rel, dest) in &profile.links {
                let link = profile_dir.join(safe_rel("links", rel)?);
                let dest = expand_home(dest);
                if link.symlink_metadata().is_ok() {
                    std::fs::remove_file(&link)?;
                }
                link_to(&dest, &link)?;
            }
            env_summary.push(format!("{var}={}", profile_dir.display()));
            env_set.push((var.clone(), profile_dir.display().to_string()));
        }

        for (var, source) in &profile.keys {
            let value = if source == "keychain" {
                secrets.get(&format!("{target}/{var}"))?
            } else if let Some(account) = source.strip_prefix("keychain:") {
                secrets.get(account)?
            } else if let Some(other) = source.strip_prefix("env:") {
                std::env::var(other).map_err(|_| ProfileError::Secret {
                    account: format!("env:{other}"),
                    reason: plyfold_i18n::tr!(
                        "環境変数がありません",
                        "The environment variable is not set",
                        "环境变量未设置",
                        "La variable de entorno no está definida",
                        "A variável de ambiente não está definida",
                        "La variable d'environnement n'est pas définie"
                    ),
                })?
            } else {
                return Err(ProfileError::BadKeySource(source.clone()));
            };
            env_summary.push(format!("{var}=*** ({} chars)", value.chars().count()));
            secret_values.push(value.clone());
            env_set.push((var.clone(), value));
        }

        for (k, v) in &profile.env {
            let v = v.replace("{profile_dir}", &profile_dir.display().to_string());
            env_summary.push(format!("{k}={v}"));
            env_set.push((k.clone(), v));
        }

        let command = match profile.command.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) if c.starts_with("~/") => expand_home(c).display().to_string(),
            Some(c) => c.to_string(),
            None => agent.command.clone(),
        };
        let args = profile.args.clone().unwrap_or_else(|| agent.args.clone());
        Ok(Resolved {
            profile: target.into(),
            agent: profile.agent.clone(),
            label: profile.label.clone().unwrap_or_else(|| target.to_string()),
            spawn: SpawnSpec { command: command.clone(), args: args.clone(), cwd: cwd.to_path_buf(), env_set, env_remove, secrets: secret_values },
            default_mode: profile.default_mode.clone(),
            mcp: self.mcp.iter().filter(|s| !profile.mcp.iter().any(|p| p.name() == s.name())).chain(&profile.mcp).cloned().collect(),
            env_summary,
        })
    }
}

/// Servers to send, and one notice per server that was left out.
/// stdio is always allowed. HTTP and SSE are sent only when the agent advertised them.
/// A relative command with no path separator is looked up on PATH, because the protocol asks for an absolute path.
/// A server that cannot be sent is skipped; the session still starts.
pub fn prepare_mcp(servers: &[McpServerDef], http: bool, sse: bool) -> (Vec<McpServer>, Vec<String>) {
    let mut out = Vec::new();
    let mut skipped = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for server in servers {
        let name = server.name().trim();
        if name.is_empty() {
            skipped.push(plyfold_i18n::tr!(
                "名前のない MCP サーバーは渡しません",
                "An MCP server with no name was not passed",
                "未传递没有名称的 MCP 服务器",
                "No se pasó un servidor MCP sin nombre",
                "Um servidor MCP sem nome não foi passado",
                "Un serveur MCP sans nom n'a pas été transmis"
            ));
            continue;
        }
        if seen.contains(name) {
            skipped.push(plyfold_i18n::tr!(
                "MCP サーバー「{name}」は渡しません。同じ名前がすでにあります",
                "MCP server “{name}” was not passed. That name is already used",
                "未传递 MCP 服务器“{name}”。已有同名服务器",
                "No se pasó el servidor MCP “{name}”. Ese nombre ya está en uso",
                "O servidor MCP “{name}” não foi passado. Esse nome já está em uso",
                "Le serveur MCP « {name} » n'a pas été transmis. Ce nom est déjà utilisé"
            ));
            continue;
        }
        let built = match server {
            McpServerDef::Stdio { command, args, .. } => match resolve_stdio(name, command) {
                Ok(path) => Ok(McpServer::Stdio(McpServerStdio::new(name, path).args(args.clone()))),
                Err(reason) => Err(reason),
            },
            McpServerDef::Http { url, .. } => remote(name, url, http, "HTTP").map(|()| McpServer::Http(McpServerHttp::new(name, url.trim()))),
            McpServerDef::Sse { url, .. } => remote(name, url, sse, "SSE").map(|()| McpServer::Sse(McpServerSse::new(name, url.trim()))),
        };
        match built {
            Ok(built) => {
                seen.insert(name.to_string());
                out.push(built);
            }
            Err(reason) => skipped.push(reason),
        }
    }
    (out, skipped)
}

impl McpServerDef {
    pub fn name(&self) -> &str {
        match self {
            Self::Stdio { name, .. } | Self::Http { name, .. } | Self::Sse { name, .. } => name,
        }
    }
}

fn resolve_stdio(name: &str, command: &str) -> Result<PathBuf, String> {
    let command = command.trim();
    if command.is_empty() {
        return Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」は渡しません。コマンドが空です",
            "MCP server “{name}” was not passed. The command is empty",
            "未传递 MCP 服务器“{name}”。命令为空",
            "No se pasó el servidor MCP “{name}”. El comando está vacío",
            "O servidor MCP “{name}” não foi passado. O comando está vazio",
            "Le serveur MCP « {name} » n'a pas été transmis. La commande est vide"
        ));
    }
    let path = Path::new(command);
    if path.is_absolute() {
        if path.is_file() {
            return Ok(path.to_path_buf());
        }
        return Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」は渡しません。コマンド {command} が見つかりません",
            "MCP server “{name}” was not passed. The command {command} was not found",
            "未传递 MCP 服务器“{name}”。找不到命令 {command}",
            "No se pasó el servidor MCP “{name}”. No se encontró el comando {command}",
            "O servidor MCP “{name}” não foi passado. O comando {command} não foi encontrado",
            "Le serveur MCP « {name} » n'a pas été transmis. La commande {command} est introuvable"
        ));
    }
    if command.contains('/') || command.contains('\\') {
        return Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」は渡しません。コマンドは絶対パスか、PATH にあるコマンド名にしてください",
            "MCP server “{name}” was not passed. Use an absolute path, or the name of a command on PATH",
            "未传递 MCP 服务器“{name}”。请使用绝对路径，或 PATH 中的命令名",
            "No se pasó el servidor MCP “{name}”. Usa una ruta absoluta o el nombre de un comando en PATH",
            "O servidor MCP “{name}” não foi passado. Use um caminho absoluto ou o nome de um comando no PATH",
            "Le serveur MCP « {name} » n'a pas été transmis. Utilisez un chemin absolu ou le nom d'une commande dans PATH"
        ));
    }
    match which::which(command) {
        Ok(found) => Ok(found),
        Err(_) => Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」は渡しません。コマンド {command} が見つかりません",
            "MCP server “{name}” was not passed. The command {command} was not found",
            "未传递 MCP 服务器“{name}”。找不到命令 {command}",
            "No se pasó el servidor MCP “{name}”. No se encontró el comando {command}",
            "O servidor MCP “{name}” não foi passado. O comando {command} não foi encontrado",
            "Le serveur MCP « {name} » n'a pas été transmis. La commande {command} est introuvable"
        )),
    }
}

fn remote(name: &str, url: &str, advertised: bool, kind: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(plyfold_i18n::tr!(
            "名前のない MCP サーバーは渡しません",
            "An MCP server with no name was not passed",
            "未传递没有名称的 MCP 服务器",
            "No se pasó un servidor MCP sin nombre",
            "Um servidor MCP sem nome não foi passado",
            "Un serveur MCP sans nom n'a pas été transmis"
        ));
    }
    if !advertised {
        return Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」は渡しません。このエージェントは {kind} に対応していません",
            "MCP server “{name}” was not passed. This agent does not support {kind}",
            "未传递 MCP 服务器“{name}”。此代理不支持 {kind}",
            "No se pasó el servidor MCP “{name}”. Este agente no admite {kind}",
            "O servidor MCP “{name}” não foi passado. Este agente não oferece suporte a {kind}",
            "Le serveur MCP « {name} » n'a pas été transmis. Cet agent ne prend pas en charge {kind}"
        ));
    }
    if mcp_url_ok(url) {
        return Ok(());
    }
    Err(plyfold_i18n::tr!(
        "MCP サーバー「{name}」は渡しません。URL は https:// で始めてください（http:// はこの機械のサーバーだけ）",
        "MCP server “{name}” was not passed. The URL must start with https:// (http:// only for a server on this machine)",
        "未传递 MCP 服务器“{name}”。URL 必须以 https:// 开头（http:// 仅限本机的服务器）",
        "No se pasó el servidor MCP “{name}”. La URL debe empezar con https:// (http:// solo para un servidor en esta máquina)",
        "O servidor MCP “{name}” não foi passado. A URL deve começar com https:// (http:// apenas para um servidor nesta máquina)",
        "Le serveur MCP « {name} » n'a pas été transmis. L'URL doit commencer par https:// (http:// uniquement pour un serveur sur cette machine)"
    ))
}

/// An MCP server's address: https anywhere, plain http only on this machine (localhost, 127.x, ::1). The traffic
/// carries the conversation, so it is not sent unencrypted across the network
pub fn mcp_url_ok(url: &str) -> bool {
    let url = url.trim();
    if url.starts_with("https://") {
        return true;
    }
    let Some(rest) = url.strip_prefix("http://") else { return false };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or("");
    let host = if let Some(v6) = host.strip_prefix('[') { v6.split(']').next().unwrap_or("") } else { host.split(':').next().unwrap_or("") };
    let host = host.to_ascii_lowercase();
    host == "localhost" || host == "::1" || host.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| ip.is_loopback())
}

/// Whether the folder itself, or any part of `rel` under it, is a symbolic link
fn through_link(dir: &Path, rel: &Path) -> bool {
    let is_link = |p: &Path| p.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink());
    let mut p = dir.to_path_buf();
    if is_link(&p) {
        return true;
    }
    for c in rel.components() {
        p.push(c);
        if is_link(&p) {
            return true;
        }
    }
    false
}

fn safe_rel(kind: &'static str, rel: &str) -> Result<PathBuf, ProfileError> {
    let p = Path::new(rel);
    if p.is_absolute() || p.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(ProfileError::PathEscape(kind, rel.into()));
    }
    Ok(p.to_path_buf())
}

fn expand_home(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().unwrap_or_default().join(rest),
        None => PathBuf::from(p),
    }
}

/// Make `link` point at `dest` (a profile's shared file or folder). A symlink on macOS; on Windows a symlink when the
/// system allows it (Developer Mode or an administrator), else a copy of a file
fn link_to(dest: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(dest, link)
    }
    #[cfg(windows)]
    {
        let made = if dest.is_dir() { std::os::windows::fs::symlink_dir(dest, link) } else { std::os::windows::fs::symlink_file(dest, link) };
        match made {
            Ok(()) => Ok(()),
            Err(_) if dest.is_file() => std::fs::copy(dest, link).map(|_| ()),
            Err(e) => Err(e),
        }
    }
}

/// Where Plyfold keeps its state: ~/Library/Application Support/plyfold on macOS, %APPDATA%\plyfold on Windows
pub fn default_state_dir() -> PathBuf {
    dirs::data_dir().map(|d| d.join("plyfold")).unwrap_or_else(|| expand_home("~/.plyfold"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn antigravity_added_from_the_registry_gets_its_config_directory_and_key() {
        let cfg = Config::from_toml("[agents.antigravity-acp]\ncommand = \"/x/agy_acp_server.par\"\n").unwrap();
        let a = &cfg.agents["antigravity-acp"];
        assert_eq!(a.config_dir_env.as_deref(), Some("GEMINI_HOME"));
        assert_eq!(a.key_envs, ["GEMINI_API_KEY"]);
        // A definition written by hand with its own settings is left alone
        let own = Config::from_toml("[agents.antigravity-acp]\ncommand = \"x\"\nconfig_dir_env = \"MINE\"\n").unwrap();
        assert_eq!(own.agents["antigravity-acp"].config_dir_env.as_deref(), Some("MINE"));
        assert!(own.agents["antigravity-acp"].key_envs.is_empty());
    }

    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("plyfold-profile-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    const TOML: &str = r#"
[profiles.claude-proxy]
agent = "claude"
label = "Claude (proxy)"
isolate = true
keys = { ANTHROPIC_AUTH_TOKEN = "keychain:proxy/KEY" }
env = { ANTHROPIC_BASE_URL = "https://example.invalid", HOME_HINT = "{profile_dir}/x" }
files = { ".claude.json" = '{ "hasCompletedOnboarding": true }' }

[profiles.codex-own]
agent = "codex"
isolate = true
keys = { OPENAI_API_KEY = "keychain" }
links = { "auth.json" = "/nonexistent/auth.json" }
"#;

    #[test]
    fn names_and_files_stay_inside_the_profile_folder() {
        let d = tmp("escape");
        let outside = d.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let secrets = MemoryStore::default();
        // A name that is a path
        let toml = r#"
[agents.c]
command = "c"
config_dir_env = "C_HOME"
[profiles."../../x"]
agent = "c"
isolate = true
"#;
        let cfg = Config::from_toml(toml).unwrap();
        assert!(matches!(cfg.resolve("../../x", &d, &d, &secrets), Err(ProfileError::PathEscape("profile", _))));
        // One run's links leave a link where the next run's files write: that write must not go through it
        // (Windows needs a privilege to make links to folders)
        #[cfg(unix)]
        {
            let profile = |body: String| {
                Config::from_toml(&format!("[agents.c]\ncommand = \"c\"\nconfig_dir_env = \"C_HOME\"\n[profiles.p]\nagent = \"c\"\nisolate = true\n{body}"))
                    .unwrap()
            };
            let links = profile(format!("links = {{ \"sub\" = \"{}\" }}\n", outside.display().to_string().replace('\\', "/")));
            links.resolve("p", &d, &d, &secrets).unwrap();
            let files = profile("files = { \"sub/note\" = \"PLYFOLD-CANARY\" }\n".into());
            assert!(matches!(files.resolve("p", &d, &d, &secrets), Err(ProfileError::PathEscape("files", _))));
            assert!(!outside.join("note").exists());
        }
    }

    #[test]
    fn builtin_agent_as_default_profile() {
        let cfg = Config::from_toml("").unwrap();
        let r = cfg.resolve("claude", &tmp("d"), Path::new("/w"), &MemoryStore::default()).unwrap();
        assert!(r.spawn.env_remove.is_empty(), "the default profile removes nothing");
        assert!(r.spawn.env_set.is_empty());
        assert_eq!(r.spawn.cwd, Path::new("/w"));
    }

    #[test]
    fn isolated_profile_with_shared_key() {
        let state = tmp("iso");
        let cfg = Config::from_toml(TOML).unwrap();
        let store = MemoryStore::from([("proxy/KEY", "sk-test-1234567890")]);
        let r = cfg.resolve("claude-proxy", &state, Path::new("/w"), &store).unwrap();
        let env: BTreeMap<_, _> = r.spawn.env_set.iter().cloned().collect();
        let dir = state.join("profiles").join("claude-proxy");
        assert_eq!(env["CLAUDE_CONFIG_DIR"], dir.display().to_string());
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "sk-test-1234567890");
        assert_eq!(env["HOME_HINT"], format!("{}/x", dir.display()));
        assert!(r.spawn.env_remove.contains(&"ANTHROPIC_API_KEY".to_string()));
        assert_eq!(r.spawn.secrets, vec!["sk-test-1234567890".to_string()]);
        assert!(dir.join(".claude.json").exists());
        assert!(r.env_summary.iter().all(|s| !s.contains("sk-test")));
        assert_eq!(r.label, "Claude (proxy)");
    }

    #[test]
    fn per_profile_keychain_account_and_links() {
        let state = tmp("link");
        let cfg = Config::from_toml(TOML).unwrap();
        let store = MemoryStore::from([("codex-own/OPENAI_API_KEY", "sk-own-abcdefgh")]);
        cfg.resolve("codex-own", &state, Path::new("/w"), &store).unwrap();
        let link = state.join("profiles").join("codex-own").join("auth.json");
        assert_eq!(std::fs::read_link(link).unwrap(), Path::new("/nonexistent/auth.json"));
    }

    #[test]
    fn missing_secret_is_an_error() {
        let cfg = Config::from_toml(TOML).unwrap();
        let err = cfg.resolve("codex-own", &tmp("miss"), Path::new("/w"), &MemoryStore::default()).unwrap_err();
        assert!(matches!(err, ProfileError::Secret { .. }));
    }

    #[test]
    fn rejects_path_escape() {
        let cfg = Config::from_toml(
            r#"
[profiles.bad]
agent = "claude"
isolate = true
files = { "../evil" = "x" }
"#,
        )
        .unwrap();
        let err = cfg.resolve("bad", &tmp("esc"), Path::new("/w"), &MemoryStore::default()).unwrap_err();
        assert!(matches!(err, ProfileError::PathEscape("files", _)));
    }

    #[test]
    fn unknown_target() {
        let cfg = Config::from_toml("").unwrap();
        assert!(matches!(cfg.resolve("nope", &tmp("u"), Path::new("/w"), &MemoryStore::default()), Err(ProfileError::UnknownTarget(_))));
    }

    #[test]
    fn plain_http_mcp_only_on_this_machine() {
        for ok in ["https://mcp.example.com/x", "http://localhost:3333/mcp", "http://127.0.0.1/mcp", "http://[::1]:8080", "http://user@localhost/mcp"] {
            assert!(mcp_url_ok(ok), "{ok}");
        }
        for bad in [
            "http://mcp.example.com/x",
            "http://192.168.1.5:3000",
            "http://localhost.evil.com/x",
            "http://127.0.0.1.nip.io",
            "ftp://localhost",
            "localhost:3000",
        ] {
            assert!(!mcp_url_ok(bad), "{bad}");
        }
    }

    #[test]
    fn mcp_round_trips_and_is_filtered_at_launch() {
        let bin = tmp("mcp-bin").join("server");
        std::fs::write(&bin, "").unwrap();
        let toml = format!(
            r#"
[profiles.p]
agent = "claude"
[[profiles.p.mcp]]
transport = "stdio"
name = "files"
command = '{}'
args = ["--flag"]
[[profiles.p.mcp]]
transport = "stdio"
name = "tools"
command = "git"
[[profiles.p.mcp]]
transport = "stdio"
name = "missing"
command = "plyfold-no-such-mcp"
[[profiles.p.mcp]]
transport = "stdio"
name = "relative"
command = "./server"
[[profiles.p.mcp]]
transport = "http"
name = "docs"
url = "https://example.invalid/mcp"
[[profiles.p.mcp]]
transport = "sse"
name = "legacy"
url = "https://example.invalid/sse"
[[profiles.p.mcp]]
transport = "http"
name = "docs"
url = "https://example.invalid/again"
[[profiles.p.mcp]]
transport = "stdio"
name = " "
command = "git"
"#,
            bin.display()
        );
        let cfg = Config::from_toml(&toml).unwrap();
        assert_eq!(cfg.profiles["p"].mcp.len(), 8);
        let again = Config::from_toml(&toml::to_string(&cfg).unwrap()).unwrap();
        assert_eq!(again.profiles["p"].mcp, cfg.profiles["p"].mcp);

        let (sent, skipped) = prepare_mcp(&cfg.profiles["p"].mcp, true, false);
        assert_eq!(sent.len(), 3, "{skipped:?}");
        match &sent[0] {
            McpServer::Stdio(s) => {
                assert_eq!(s.command, bin);
                assert_eq!(s.args, ["--flag"]);
                assert!(s.env.is_empty());
            }
            other => panic!("stdio first, got {other:?}"),
        }
        match &sent[1] {
            McpServer::Stdio(s) => assert!(s.command.is_absolute()),
            other => panic!("git resolved, got {other:?}"),
        }
        match &sent[2] {
            McpServer::Http(s) => {
                assert_eq!(s.url, "https://example.invalid/mcp");
                assert!(s.headers.is_empty());
            }
            other => panic!("http sent, got {other:?}"),
        }
        let notes = skipped.join("\n");
        for name in ["missing", "relative", "legacy", "docs"] {
            assert!(notes.contains(name), "{notes}");
        }
        assert!(notes.contains("名前のない") || notes.contains("no name") || notes.contains("没有名称"), "{notes}");

        let (no_http, skipped) = prepare_mcp(&cfg.profiles["p"].mcp, false, false);
        assert!(no_http.iter().all(|s| !matches!(s, McpServer::Http(_))));
        assert!(skipped.iter().any(|s| s.contains("docs") && s.contains("HTTP")));
    }

    #[test]
    fn a_fallback_is_another_profile_of_the_same_agent() {
        let cfg = Config::from_toml(
            r#"
[profiles.a]
agent = "claude"
isolate = true
fallback = "b"
[profiles.b]
agent = "claude"
fallback = "c"
keys = { ANTHROPIC_API_KEY = "keychain" }
[profiles.c]
agent = "codex"
keys = { OPENAI_API_KEY = "keychain" }
[profiles.self]
agent = "claude"
fallback = "self"
keys = { ANTHROPIC_API_KEY = "keychain" }
[profiles.to-login]
agent = "claude"
fallback = "login"
[profiles.login]
agent = "claude"
isolate = true
[profiles.to-sub]
agent = "claude"
fallback = "sub"
[profiles.sub]
agent = "claude"
keys = { CLAUDE_CODE_OAUTH_TOKEN = "keychain" }
[profiles.to-bare]
agent = "claude"
fallback = "claude"
"#,
        )
        .unwrap();
        assert_eq!(cfg.fallback_for("a").as_deref(), Some("b"));
        assert_eq!(cfg.fallback_for("b"), None, "another agent would not have the conversation");
        assert_eq!(cfg.fallback_for("self"), None);
        assert_eq!(cfg.fallback_for("missing"), None);
        // Only to a key billed by use: not to another sign-in or subscription token
        assert_eq!(cfg.fallback_for("to-login"), None);
        assert_eq!(cfg.fallback_for("to-sub"), None);
        assert_eq!(cfg.fallback_for("to-bare"), None, "the bare agent uses the CLI's own sign-in");
        let state = Path::new("/state");
        assert_eq!(cfg.data_dir_of("a", state), Some(state.join("profiles").join("a")));
        assert_eq!(cfg.data_dir_of("b", state), None, "not isolated: the usual config");
    }

    #[test]
    fn shared_mcp_servers_reach_every_profile_unless_it_has_its_own() {
        let cfg = Config::from_toml(
            r#"
[[mcp]]
transport = "http"
name = "docs"
url = "https://shared.example.com/docs"
[[mcp]]
transport = "http"
name = "search"
url = "https://shared.example.com/search"
[profiles.p]
agent = "claude"
[[profiles.p.mcp]]
transport = "http"
name = "docs"
url = "https://own.example.com/docs"
"#,
        )
        .unwrap();
        let state = tmp("shared-mcp");
        let r = cfg.resolve("p", &state, &state, &MemoryStore::default()).unwrap();
        let urls: Vec<_> = r
            .mcp
            .iter()
            .map(|s| match s {
                McpServerDef::Http { url, .. } => url.as_str(),
                _ => "",
            })
            .collect();
        assert_eq!(urls, ["https://shared.example.com/search", "https://own.example.com/docs"]);
        let plain = cfg.resolve("claude", &state, &state, &MemoryStore::default()).unwrap();
        assert_eq!(plain.mcp.len(), 2, "a bare agent gets the shared ones too");
    }

    #[test]
    fn config_dir_points_the_cli_at_an_existing_directory() {
        let cfg = Config::from_toml("[profiles.codex-work]\nagent = \"codex\"\nconfig_dir = \"~/.codex-work\"\n").unwrap();
        let state = Path::new("/tmp/plyfold-state");
        let r = cfg.resolve("codex-work", state, Path::new("/tmp"), &crate::secrets::MemoryStore::default()).unwrap();
        let home = dirs::home_dir().unwrap().join(".codex-work").display().to_string();
        assert!(r.spawn.env_set.contains(&("CODEX_HOME".to_string(), home.clone())));
        assert!(!r.spawn.env_remove.is_empty(), "keys from the shell must not override this sign-in");
        assert_eq!(cfg.data_dir_of("codex-work", state), Some(PathBuf::from(home)));
        assert!(!state.join("profiles").join("codex-work").exists());
    }

    #[test]
    fn a_profile_can_replace_the_agents_command() {
        let cfg = Config::from_toml(
            "[profiles.local]\nagent = \"gemini\"\ncommand = \"~/bin/gemini\"\n[profiles.other]\nagent = \"gemini\"\ncommand = \"gemini\"\nargs = [\"acp\"]\n",
        )
        .unwrap();
        let s = crate::secrets::MemoryStore::default();
        let r = cfg.resolve("local", Path::new("/tmp/s"), Path::new("/tmp"), &s).unwrap();
        assert_eq!(r.spawn.command, dirs::home_dir().unwrap().join("bin/gemini").display().to_string());
        assert_eq!(r.spawn.args, builtin_agents()["gemini"].args, "arguments stay the agent's own");
        let r = cfg.resolve("other", Path::new("/tmp/s"), Path::new("/tmp"), &s).unwrap();
        assert_eq!((r.spawn.command.as_str(), r.spawn.args), ("gemini", vec!["acp".to_string()]));
        assert_eq!(cfg.resolve("gemini", Path::new("/tmp/s"), Path::new("/tmp"), &s).unwrap().spawn.command, "npx");
    }

    #[test]
    fn antigravity_is_built_in_and_a_downloaded_copy_replaces_it() {
        let built_in = Config::from_toml("").unwrap();
        let a = &built_in.agents["antigravity-acp"];
        assert_eq!((a.command.as_str(), a.config_dir_env.as_deref(), a.registry_version.as_deref()), ("agy_acp_server", Some("GEMINI_HOME"), None));
        assert!(built_in.agents.contains_key("gemini"), "Gemini CLI stays built in until Google ends it");
        let downloaded = Config::from_toml("[agents.antigravity-acp]\ncommand = \"/x/agy\"\nregistry_version = \"1.5.2\"\n").unwrap();
        assert_eq!(downloaded.agents["antigravity-acp"].command, "/x/agy");
        assert_eq!(downloaded.agents["antigravity-acp"].config_dir_env.as_deref(), Some("GEMINI_HOME"));
    }
}
