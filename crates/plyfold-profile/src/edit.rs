//! A simplified profile form for editing from the UI, and rewriting config.toml
//!
//! The UI deals with auth kind, base URL, dedicated directory and MCP servers.
//! Per-agent env var names and the contents of Codex's config.toml are decided here.
//! Hand-written fields (default_mode, links, ...) survive a save. MCP servers are edited in the form,
//! so a save writes the list the form is showing.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use toml_edit::DocumentMut;

use crate::{
    Config, DailyLimit, McpAuthDef, McpScope, McpServerDef, ProfileDef, ProfileError, SecretStore, forbidden_http_header_name, forbidden_mcp_env_name,
    mcp_bearer_account, mcp_env_account, mcp_header_account, normalize_bearer_token, valid_http_header_name, valid_http_header_value, valid_mcp_env_name,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthKind {
    /// Reuse the CLI's existing login as is
    Login,
    /// Connect to the official API with a key
    Api,
    /// Custom provider (base URL + key)
    Custom,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProfileForm {
    pub name: String,
    pub agent: String,
    pub label: Option<String>,
    pub auth: AuthKind,
    pub base_url: Option<String>,
    pub isolate: bool,
    /// An existing config directory to use as it is (`~/.codex-work`); takes the place of `isolate`
    #[serde(default)]
    pub config_dir: Option<String>,
    /// Program to launch instead of the agent's own (empty: the agent's standard)
    #[serde(default)]
    pub command: Option<String>,
    /// MCP servers. `transport` is `stdio`, `http` or `sse`. `args` is only used for stdio
    #[serde(default)]
    pub mcp: Vec<McpForm>,
    /// Profile to continue with when this one's key hits a rate or usage limit (same agent)
    #[serde(default)]
    pub fallback: Option<String>,
    /// Model name to send instead of the agent's own (a custom provider often has names of its own)
    #[serde(default)]
    pub model: Option<String>,
    /// A plugin provider behind the custom provider's base URL
    #[serde(default)]
    pub provider: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpAuthKind {
    #[default]
    None,
    Bearer,
    Headers,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpHeaderForm {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_name: Option<String>,
    #[serde(default)]
    pub has_value: bool,
    /// Write-only when saving from the UI; always None when returned to the UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpEnvForm {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_name: Option<String>,
    /// True: stored in OS keychain (`env_keys`). False: stored in config.toml (`env`).
    #[serde(default = "default_true")]
    pub secret: bool,
    #[serde(default)]
    pub has_value: bool,
    /// Plain value when `secret == false`; write-only secret input when `secret == true` (always None on read).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

/// One MCP server in the form. Unused fields stay empty (a URL for stdio, a command for HTTP)
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct McpForm {
    pub transport: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_name: Option<String>,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub auth_kind: McpAuthKind,
    #[serde(default)]
    pub bearer_set: bool,
    /// Write-only bearer token when saving from the UI; always None when returned to the UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_value: Option<String>,
    #[serde(default)]
    pub headers: Vec<McpHeaderForm>,
    #[serde(default)]
    pub env: Vec<McpEnvForm>,
}

/// How each agent receives the key and base URL
struct AuthSpec {
    api_key: &'static str,
    custom_key: &'static str,
    /// If None, the base URL is written to the agent's own config file (Codex's config.toml, OpenCode's
    /// opencode.json)
    custom_base: Option<&'static str>,
    /// Whether a custom provider needs a config file of its own (which means a directory of its own)
    writes_config: bool,
}

/// Env var that passes the key for a Codex custom provider (env_key in config.toml)
const CODEX_PROVIDER_KEY: &str = "PLYFOLD_PROVIDER_KEY";

/// OpenCode reads the key from the provider block of opencode.json, so no variable carries it
const OPENCODE_PROVIDER_KEY: &str = "OPENCODE_PROVIDER_KEY";

/// Where opencode.json goes inside a profile directory: XDG_CONFIG_HOME is the profile directory, and OpenCode reads
/// its configuration from $XDG_CONFIG_HOME/opencode/opencode.json
const OPENCODE_CONFIG_FILE: &str = "opencode/opencode.json";

fn spec(agent: &str) -> Option<AuthSpec> {
    match agent {
        "claude" => {
            Some(AuthSpec { api_key: "ANTHROPIC_API_KEY", custom_key: "ANTHROPIC_AUTH_TOKEN", custom_base: Some("ANTHROPIC_BASE_URL"), writes_config: false })
        }
        "codex" => Some(AuthSpec { api_key: "OPENAI_API_KEY", custom_key: CODEX_PROVIDER_KEY, custom_base: None, writes_config: true }),
        "opencode" => Some(AuthSpec { api_key: "OPENAI_API_KEY", custom_key: OPENCODE_PROVIDER_KEY, custom_base: None, writes_config: true }),
        // Antigravity (from the ACP Registry): a Gemini API key, and a gateway through the same base URL variable
        "antigravity-acp" => {
            Some(AuthSpec { api_key: "GEMINI_API_KEY", custom_key: "GEMINI_API_KEY", custom_base: Some("GOOGLE_GEMINI_BASE_URL"), writes_config: false })
        }
        _ => None,
    }
}

/// Auth kinds available for this agent
pub fn supported_auth(agent: &str) -> Vec<AuthKind> {
    match spec(agent) {
        Some(_) => vec![AuthKind::Login, AuthKind::Api, AuthKind::Custom],
        None => vec![AuthKind::Login],
    }
}

/// Env var that carries the key (None for login)
pub fn key_var(agent: &str, auth: AuthKind) -> Option<&'static str> {
    let s = spec(agent)?;
    match auth {
        AuthKind::Login => None,
        AuthKind::Api => Some(s.api_key),
        AuthKind::Custom => Some(s.custom_key),
    }
}

/// Variables that set Claude Code's model: the default, what each alias in its model menu stands for, and helper
/// agents. All get the same name, so every choice in the menu reaches a provider that knows only its own names
const CLAUDE_MODEL_VARS: [&str; 5] =
    ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"];
const GEMINI_MODEL_VAR: &str = "GEMINI_MODEL";

/// Codex's config.toml: the custom provider (when there is a base URL) and the model (when one is set)
fn codex_toml(base_url: Option<&str>, model: Option<&str>) -> String {
    let mut doc: DocumentMut = match base_url {
        Some(url) => codex_provider_toml(url).parse().unwrap_or_default(),
        None => DocumentMut::new(),
    };
    if let Some(m) = model {
        doc["model"] = toml_edit::value(m);
    }
    doc.to_string()
}

fn codex_model(files: &BTreeMap<String, String>) -> Option<String> {
    let doc: DocumentMut = files.get("config.toml")?.parse().ok()?;
    doc.get("model")?.as_str().map(str::to_string)
}

fn codex_provider_toml(base_url: &str) -> String {
    let mut doc = DocumentMut::new();
    doc["model_provider"] = toml_edit::value("plyfold");
    let mut p = toml_edit::Table::new();
    p["name"] = toml_edit::value("plyfold");
    p["base_url"] = toml_edit::value(base_url);
    p["env_key"] = toml_edit::value(CODEX_PROVIDER_KEY);
    p["wire_api"] = toml_edit::value("responses");
    let mut providers = toml_edit::Table::new();
    providers.set_implicit(true);
    providers["plyfold"] = toml_edit::Item::Table(p);
    doc["model_providers"] = toml_edit::Item::Table(providers);
    doc.to_string()
}

fn codex_base_url(files: &BTreeMap<String, String>) -> Option<String> {
    let doc: DocumentMut = files.get("config.toml")?.parse().ok()?;
    let name = doc.get("model_provider")?.as_str()?;
    doc.get("model_providers")?.get(name)?.get("base_url")?.as_str().map(str::to_string)
}

/// OpenCode's opencode.json: the custom provider (when there is a base URL) and the model (when one is set).
/// The key is not written here: the file names the environment variable it arrives in, as Codex's config.toml does
/// The base to give the Anthropic SDK for an Anthropic-format endpoint such as `https://gw.example.com/v1/messages`: the SDK adds
/// `/messages` itself. None for anything else (an OpenAI-compatible base, which gets `/chat/completions`)
fn anthropic_base(url: &str) -> Option<&str> {
    url.trim_end_matches('/').strip_suffix("/messages")
}

const OPENCODE_OPENAI_PACKAGE: &str = "@ai-sdk/openai-compatible";
const OPENCODE_ANTHROPIC_PACKAGE: &str = "@ai-sdk/anthropic";

fn opencode_json(base_url: Option<&str>, model: Option<&str>) -> String {
    let mut doc = serde_json::Map::new();
    if let Some(url) = base_url {
        let mut provider = serde_json::Map::new();
        // A URL ending in /messages is Anthropic's format; OpenCode would otherwise append /chat/completions to it
        let (package, url) = match anthropic_base(url) {
            Some(base) => (OPENCODE_ANTHROPIC_PACKAGE, base),
            None => (OPENCODE_OPENAI_PACKAGE, url),
        };
        provider.insert("npm".into(), serde_json::Value::String(package.into()));
        provider.insert("name".into(), serde_json::Value::String("Plyfold".into()));
        let mut options = serde_json::Map::new();
        options.insert("baseURL".into(), serde_json::Value::String(url.into()));
        // OpenCode reads `{env:VAR}` in the file, so the key stays out of it (as with Codex's env_key)
        options.insert("apiKey".into(), serde_json::Value::String(format!("{{env:{OPENCODE_PROVIDER_KEY}}}")));
        provider.insert("options".into(), serde_json::Value::Object(options));
        let mut models = serde_json::Map::new();
        if let Some(m) = model {
            let mut entry = serde_json::Map::new();
            entry.insert("name".into(), serde_json::Value::String(m.into()));
            models.insert(m.into(), serde_json::Value::Object(entry));
        }
        provider.insert("models".into(), serde_json::Value::Object(models));
        let mut providers = serde_json::Map::new();
        providers.insert("plyfold".into(), serde_json::Value::Object(provider));
        doc.insert("provider".into(), serde_json::Value::Object(providers));
        if let Some(m) = model {
            // Models are chosen as "<provider>/<model>"
            doc.insert("model".into(), serde_json::Value::String(format!("plyfold/{m}")));
        }
    } else if let Some(m) = model {
        doc.insert("model".into(), serde_json::Value::String(m.into()));
    }
    serde_json::to_string_pretty(&serde_json::Value::Object(doc)).unwrap_or_default()
}

/// The base URL and model written to opencode.json, when it holds a Plyfold provider
fn opencode_parts(files: &BTreeMap<String, String>) -> (Option<String>, Option<String>) {
    let Some(doc) = files.get(OPENCODE_CONFIG_FILE).and_then(|t| serde_json::from_str::<serde_json::Value>(t).ok()) else {
        return (None, None);
    };
    let anthropic = doc["provider"]["plyfold"]["npm"].as_str() == Some(OPENCODE_ANTHROPIC_PACKAGE);
    let base = doc["provider"]["plyfold"]["options"]["baseURL"]
        .as_str()
        .map(|b| if anthropic { format!("{}/messages", b.trim_end_matches('/')) } else { b.to_string() });
    let model = doc["provider"]["plyfold"]["models"]
        .as_object()
        .and_then(|m| m.keys().next().cloned())
        .or_else(|| doc["model"].as_str().map(|m| m.strip_prefix("plyfold/").unwrap_or(m).to_string()));
    (base, model)
}

/// Converts a stored definition into the UI form
pub fn describe(name: &str, def: &ProfileDef) -> ProfileForm {
    let base = |var: Option<&str>| match var {
        Some(v) => def.env.get(v).cloned(),
        None if def.agent == "opencode" => opencode_parts(&def.files).0,
        None => codex_base_url(&def.files),
    };
    let (auth, base_url) = match spec(&def.agent) {
        Some(s) if def.keys.contains_key(s.custom_key) && base(s.custom_base).is_some() => (AuthKind::Custom, base(s.custom_base)),
        Some(s) if def.keys.contains_key(s.api_key) => (AuthKind::Api, None),
        _ => (AuthKind::Login, None),
    };
    ProfileForm {
        name: name.into(),
        agent: def.agent.clone(),
        label: def.label.clone(),
        auth,
        base_url,
        isolate: def.isolate,
        config_dir: def.config_dir.clone(),
        command: def.command.clone(),
        mcp: def.mcp.iter().map(McpForm::from).collect(),
        fallback: def.fallback.clone(),
        provider: def.provider.clone().filter(|_| auth == AuthKind::Custom),
        model: match def.agent.as_str() {
            "claude" => def.env.get(CLAUDE_MODEL_VARS[0]).cloned(),
            "codex" => codex_model(&def.files),
            "opencode" => opencode_parts(&def.files).1,
            _ => None,
        },
    }
}

/// Converts a stored profile definition into the UI form, checking whether each MCP secret exists in the keychain.
/// Secret values are never returned.
pub fn describe_with_secrets(name: &str, def: &ProfileDef, secrets: &dyn SecretStore) -> ProfileForm {
    let mut form = describe(name, def);
    let scope = McpScope::Profile(name.to_string());
    form.mcp = def.mcp.iter().map(|server| mcp_form_with_secrets(server, &scope, secrets)).collect();
    form
}

/// Converts a stored MCP server definition into the UI form and populates `bearer_set` / `has_value` from the keychain.
/// Secret values are never returned.
pub fn mcp_form_with_secrets(server: &McpServerDef, scope: &McpScope, secrets: &dyn SecretStore) -> McpForm {
    let mut form = McpForm::from(server);
    form.original_name = Some(server.name().to_string());
    match server {
        McpServerDef::Stdio { name, .. } => {
            for entry in &mut form.env {
                entry.original_name = Some(entry.name.clone());
                if entry.secret {
                    entry.has_value = secrets.get(&mcp_env_account(scope, name, &entry.name)).is_ok();
                    entry.value = None;
                }
            }
        }
        McpServerDef::Http { name, auth, .. } | McpServerDef::Sse { name, auth, .. } => match auth {
            McpAuthDef::None => {}
            McpAuthDef::Bearer => {
                form.bearer_set = secrets.get(&mcp_bearer_account(scope, name)).is_ok();
                form.bearer_value = None;
            }
            McpAuthDef::Headers { .. } => {
                for header in &mut form.headers {
                    header.original_name = Some(header.name.clone());
                    header.has_value = secrets.get(&mcp_header_account(scope, name, &header.name)).is_ok();
                    header.value = None;
                }
            }
        },
    }
    form
}

impl From<&McpServerDef> for McpForm {
    fn from(server: &McpServerDef) -> Self {
        match server {
            McpServerDef::Stdio { name, command, args, env, env_keys } => {
                let mut env_rows: Vec<McpEnvForm> = env
                    .iter()
                    .map(|(k, v)| McpEnvForm { name: k.clone(), original_name: None, secret: false, has_value: true, value: Some(v.clone()) })
                    .collect();
                env_rows.extend(env_keys.iter().map(|k| McpEnvForm { name: k.clone(), original_name: None, secret: true, has_value: false, value: None }));
                Self { transport: "stdio".into(), name: name.clone(), command: command.clone(), args: args.clone(), env: env_rows, ..Default::default() }
            }
            McpServerDef::Http { name, url, auth } | McpServerDef::Sse { name, url, auth } => {
                let transport = if matches!(server, McpServerDef::Http { .. }) { "http" } else { "sse" };
                let (auth_kind, headers) = match auth {
                    McpAuthDef::None => (McpAuthKind::None, Vec::new()),
                    McpAuthDef::Bearer => (McpAuthKind::Bearer, Vec::new()),
                    McpAuthDef::Headers { header_names } => (
                        McpAuthKind::Headers,
                        header_names.iter().map(|h| McpHeaderForm { name: h.clone(), original_name: None, has_value: false, value: None }).collect(),
                    ),
                };
                Self { transport: transport.into(), name: name.clone(), url: url.clone(), auth_kind, headers, ..Default::default() }
            }
        }
    }
}

/// Builds a definition from the UI form, keeping fields of the existing definition that the UI does not handle
pub fn to_def(form: &ProfileForm, existing: Option<&ProfileDef>) -> Result<ProfileDef, ProfileError> {
    let mut def = existing.cloned().unwrap_or_default();
    let changed_agent = def.agent != form.agent;
    def.agent = form.agent.clone();
    def.label = form.label.clone().filter(|l| !l.trim().is_empty());
    let config_dir = form.config_dir.as_deref().map(str::trim).filter(|d| !d.is_empty());
    def.config_dir = config_dir.map(str::to_string);
    def.command = form.command.as_deref().map(str::trim).filter(|c| !c.is_empty()).map(str::to_string);
    def.isolate = form.isolate && config_dir.is_none();
    def.fallback = form.fallback.clone().filter(|f| !f.trim().is_empty() && *f != form.name);
    def.provider = form.provider.clone().filter(|p| form.auth == AuthKind::Custom && !p.trim().is_empty());

    let s = spec(&form.agent);
    if form.auth != AuthKind::Login && s.is_none() {
        return Err(ProfileError::Form(plyfold_i18n::tr!(
            "{} はキーでの接続に対応していません",
            "{} does not support connecting with a key",
            "{} 不支持通过 API 密钥连接",
            "{} no admite la conexión con una clave",
            "{} não oferece suporte à conexão com uma chave",
            "{} ne prend pas en charge la connexion par clé",
            "{0}은 키를 사용하여 연결을 지원하지 않습니다",
            "{0} не поддерживает подключение с использованием ключа",
            form.agent
        )));
    }
    // Replace only the variables the UI manages (leave the others alone)
    let all_key_vars = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY", CODEX_PROVIDER_KEY, OPENCODE_PROVIDER_KEY];
    let all_base_vars = ["ANTHROPIC_BASE_URL", "GOOGLE_GEMINI_BASE_URL"];
    let old_keys = std::mem::take(&mut def.keys);
    let keep_source = |var: &str| old_keys.get(var).filter(|_| !changed_agent).cloned().unwrap_or_else(|| "keychain".into());
    for (k, v) in &old_keys {
        if !all_key_vars.contains(&k.as_str()) {
            def.keys.insert(k.clone(), v.clone());
        }
    }
    for v in all_base_vars.iter().chain(&CLAUDE_MODEL_VARS).chain(&[GEMINI_MODEL_VAR]) {
        def.env.remove(*v);
    }
    let model = form.model.as_deref().map(str::trim).filter(|m| !m.is_empty());
    if let Some(m) = model
        && (m.len() > 200 || m.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"' || c == '\\'))
    {
        return Err(ProfileError::Form(plyfold_i18n::tr!(
            "モデル名に空白や引用符は使えません",
            "A model name has no spaces or quotes",
            "模型名称不能包含空格或引号",
            "El nombre del modelo no puede tener espacios ni comillas",
            "O nome do modelo não pode conter espaços ou aspas",
            "Le nom du modèle ne peut pas contenir d'espaces ni de guillemets",
            "모델 이름에는 공백이나 인용문이 없습니다",
            "Название модели не должно содержать пробелов или скобок"
        )));
    }
    if def.agent == "codex" || changed_agent {
        def.files.remove("config.toml");
    }
    if def.agent == "opencode" || changed_agent {
        def.files.remove(OPENCODE_CONFIG_FILE);
    }

    if let (Some(s), Some(var)) = (s, key_var(&form.agent, form.auth)) {
        def.keys.insert(var.into(), keep_source(var));
        if form.auth == AuthKind::Custom {
            let url = form.base_url.as_deref().map(str::trim).filter(|u| !u.is_empty()).ok_or_else(|| {
                ProfileError::Form(plyfold_i18n::tr!(
                    "ベース URL を入力してください",
                    "Enter a base URL",
                    "请输入 Base URL",
                    "Ingresa una URL base",
                    "Insira uma URL base",
                    "Saisissez une URL de base",
                    "기본 URL을 입력하세요",
                    "Введите базовый URL-адрес"
                ))
            })?;
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                return Err(ProfileError::Form(plyfold_i18n::tr!(
                    "ベース URL は http:// か https:// で始めてください",
                    "The base URL must start with http:// or https://",
                    "Base URL 必须以 http:// 或 https:// 开头",
                    "La URL base debe empezar con http:// o https://",
                    "A URL base deve começar com http:// ou https://",
                    "L'URL de base doit commencer par http:// ou https://",
                    "기본 URL은 http:// 또는 https://로 시작해야 합니다",
                    "Основная URL должна начинаться с http:// или https://"
                )));
            }
            match s.custom_base {
                Some(env) => {
                    def.env.insert(env.into(), url.into());
                }
                None if s.writes_config => {
                    // Codex and OpenCode keep the provider in a config file, so they need a dedicated directory
                    def.isolate = true;
                    if def.agent == "opencode" {
                        def.files.insert(OPENCODE_CONFIG_FILE.into(), opencode_json(Some(url), model));
                    } else {
                        def.files.insert("config.toml".into(), codex_toml(Some(url), model));
                    }
                }
                None => {} // an agent with no way to take a base URL (none today)
            }
        }
    }
    if let Some(m) = model {
        match def.agent.as_str() {
            "claude" => {
                for v in CLAUDE_MODEL_VARS {
                    def.env.insert(v.into(), m.into());
                }
            }
            // Already written with the provider; otherwise a config.toml of its own (so a directory of its own)
            "codex" if !def.files.contains_key("config.toml") => {
                def.isolate = true;
                def.files.insert("config.toml".into(), codex_toml(None, Some(m)));
            }
            // The model goes in the provider block, so a provider needs one; without it, only the model is written
            "opencode" => {
                def.isolate = true;
                let base = opencode_parts(&def.files).0;
                def.files.insert(OPENCODE_CONFIG_FILE.into(), opencode_json(base.as_deref(), Some(m)));
            }
            _ => {}
        }
    }
    if config_dir.is_some() && def.isolate {
        // A custom provider or a model written for Codex or OpenCode lives in a directory of Plyfold's own
        return Err(ProfileError::Form(plyfold_i18n::tr!(
            "このプロファイルの設定は専用ディレクトリに書き込むため、既存の設定ディレクトリとは併用できません",
            "This profile's settings are written to a directory of its own, so it cannot use an existing config directory",
            "此配置文件的设置会写入专用目录，因此不能与现有设置目录一起使用",
            "La configuración de este perfil se guarda en su propio directorio, por lo que no puede usar un directorio de configuración existente",
            "As configurações deste perfil são gravadas em um diretório próprio, portanto não pode usar um diretório de configuração existente",
            "Les paramètres de ce profil sont écrits dans son propre répertoire ; il ne peut donc pas utiliser un répertoire de configuration existant",
            "이 프로필의 설정은 별도의 디렉터리에 저장되므로, 기존의 설정 파일을 사용할 수 없습니다.",
            "Настройки этого профиля сохраняются в отдельной директиве, поэтому они не могут использовать существующую директиву конфигурации."
        )));
    }
    def.mcp = mcp_servers(&form.mcp)?;
    Ok(def)
}

/// Servers from the UI form, checked; names must not repeat
pub fn mcp_servers(forms: &[McpForm]) -> Result<Vec<McpServerDef>, ProfileError> {
    let servers = forms.iter().map(mcp_from_form).collect::<Result<Vec<_>, _>>()?;
    let mut names = std::collections::HashSet::new();
    for server in &servers {
        let name = server.name();
        if !names.insert(name.to_string()) {
            return Err(ProfileError::Form(plyfold_i18n::tr!(
                "MCP サーバーの名前「{name}」が重複しています",
                "MCP server name “{name}” is used more than once",
                "MCP 服务器的名称“{name}”重复",
                "El nombre de servidor MCP “{name}” se usa más de una vez",
                "O nome do servidor MCP “{name}” é usado mais de uma vez",
                "Le nom du serveur MCP « {name} » est utilisé plusieurs fois",
                "MCP 서버 이름 “{name}”이 중복으로 사용되고 있습니다",
                "Название сервера MCP “{name}” используется более одного раза"
            )));
        }
    }
    Ok(servers)
}

/// Writes the MCP servers shared by every profile ([[mcp]] at the top of config.toml); an empty list removes them
pub fn set_shared_mcp(path: &Path, servers: &[McpServerDef]) -> Result<(), ProfileError> {
    let mut doc = read_doc(path)?;
    doc.remove("mcp");
    if !servers.is_empty() {
        #[derive(Serialize)]
        struct Shared<'a> {
            mcp: &'a [McpServerDef],
        }
        let value = toml_edit::ser::to_document(&Shared { mcp: servers }).map_err(|e| ProfileError::Form(e.to_string()))?;
        if let Some(item) = value.get("mcp") {
            // [[mcp]] headers: valid wherever they land among [agents] and [profiles]
            doc.insert("mcp", item.clone());
        }
    }
    write_doc(path, &doc)
}

fn mcp_from_form(form: &McpForm) -> Result<McpServerDef, ProfileError> {
    let name = form.name.trim();
    if name.is_empty() || name.len() > 40 || name.chars().any(char::is_whitespace) {
        return Err(ProfileError::Form(plyfold_i18n::tr!(
            "MCP サーバーの名前は空白を入れず、40 文字までにしてください",
            "An MCP server name has no spaces and is at most 40 characters",
            "MCP 服务器的名称不能含空格，且不超过 40 个字符",
            "El nombre de un servidor MCP no debe tener espacios y debe tener como máximo 40 caracteres",
            "O nome de um servidor MCP não pode ter espaços e deve ter no máximo 40 caracteres",
            "Le nom d'un serveur MCP ne doit pas contenir d'espaces et doit comporter au maximum 40 caractères",
            "MCP 서버 이름은 공백이 없으며, 최대 40자입니다.",
            "Название сервера MCP не содержит пробелов и имеет максимум 40 символов."
        )));
    }
    let names_ok = name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.');
    if !names_ok {
        return Err(ProfileError::Form(plyfold_i18n::tr!(
            "MCP サーバーの名前は英数字と . - _ だけにしてください",
            "Use only letters, digits, . - and _ in an MCP server name",
            "MCP 服务器的名称只能包含字母、数字、.、- 和 _",
            "Usa solo letras, dígitos, . - y _ en el nombre de un servidor MCP",
            "Use apenas letras, dígitos, . - e _ no nome de um servidor MCP",
            "Utilisez uniquement des lettres, des chiffres, . - et _ dans le nom d'un serveur MCP",
            "MCP 서버 이름에는 문자, 숫자, 점(-), 하이픈(_)만 사용해야 합니다",
            "Используйте только буквы, цифры, знаки . и _ в названии сервера MCP"
        )));
    }
    match form.transport.as_str() {
        "stdio" => {
            let command = form.command.trim();
            if command.is_empty() {
                return Err(ProfileError::Form(plyfold_i18n::tr!(
                    "MCP サーバー「{name}」のコマンドを入力してください",
                    "Enter a command for MCP server “{name}”",
                    "请输入 MCP 服务器“{name}”的命令",
                    "Ingresa un comando para el servidor MCP “{name}”",
                    "Insira um comando para o servidor MCP “{name}”",
                    "Saisissez une commande pour le serveur MCP « {name} »",
                    "“{name}”이라는 MCP 서버에 대한 명령어를 입력하세요",
                    "Введите команду для сервера MCP “{name}”"
                )));
            }
            let args = form.args.iter().map(|a| a.trim()).filter(|a| !a.is_empty()).map(str::to_string).collect();
            let mut plain_env = BTreeMap::new();
            let mut env_keys = Vec::new();
            let mut seen_env = HashSet::new();
            for entry in &form.env {
                let var = entry.name.trim();
                if !valid_mcp_env_name(var) {
                    return Err(ProfileError::Form(plyfold_i18n::tr!(
                        "MCP サーバー「{name}」の環境変数名「{var}」が不正です（英字または _ で始め、英数字と _ のみ）",
                        "Invalid environment variable name “{var}” for MCP server “{name}” (start with a letter or _, then letters, digits, or _)",
                        "MCP 服务器“{name}”的环境变量名“{var}”无效（需以字母或 _ 开头，仅限字母、数字和 _）",
                        "El nombre de variable de entorno “{var}” del servidor MCP “{name}” no es válido (debe empezar con una letra o _ y usar solo letras, dígitos o _)",
                        "Nome de variável de ambiente inválido “{var}” para o servidor MCP “{name}” (comece com uma letra ou _ e use apenas letras, dígitos ou _)",
                        "Nom de variable d'environnement invalide « {var} » pour le serveur MCP « {name} » (commencez par une lettre ou _, puis lettres, chiffres ou _)",
                        "MCP 서버 ‘{name}’의 환경 변수 이름 ‘{var}’이(가) 올바르지 않습니다 (영문자 또는 _로 시작하고 영문자, 숫자, _만 사용)",
                        "Недопустимое имя переменной окружения «{var}» для MCP-сервера «{name}» (начинайте с буквы или _, далее только буквы, цифры и _)"
                    )));
                }
                if forbidden_mcp_env_name(var) {
                    return Err(ProfileError::Form(plyfold_i18n::tr!(
                        "MCP サーバー「{name}」の環境変数「{var}」はセキュリティのため指定できません",
                        "Environment variable “{var}” cannot be set for MCP server “{name}” for security reasons",
                        "出于安全原因，无法为 MCP 服务器“{name}”设置环境变量“{var}”",
                        "Por motivos de seguridad, no se puede definir la variable de entorno “{var}” en el servidor MCP “{name}”",
                        "Por motivos de segurança, não é possível definir a variável de ambiente “{var}” no servidor MCP “{name}”",
                        "Pour des raisons de sécurité, la variable d'environnement « {var} » ne peut pas être définie pour le serveur MCP « {name} »",
                        "보안상 MCP 서버 ‘{name}’의 환경 변수 ‘{var}’은(는) 지정할 수 없습니다",
                        "Переменную окружения «{var}» нельзя задать для MCP-сервера «{name}» из соображений безопасности"
                    )));
                }
                if !seen_env.insert(var.to_string()) {
                    return Err(ProfileError::Form(plyfold_i18n::tr!(
                        "MCP サーバー「{name}」の環境変数「{var}」が重複しています",
                        "Duplicate environment variable “{var}” in MCP server “{name}”",
                        "MCP 服务器“{name}”的环境变量“{var}”重复",
                        "La variable de entorno “{var}” está duplicada en el servidor MCP “{name}”",
                        "A variável de ambiente “{var}” está duplicada no servidor MCP “{name}”",
                        "La variable d'environnement « {var} » est en double dans le serveur MCP « {name} »",
                        "MCP 서버 ‘{name}’의 환경 변수 ‘{var}’이(가) 중복되었습니다",
                        "Переменная окружения «{var}» для MCP-сервера «{name}» указана повторно"
                    )));
                }
                if let Some(val) = entry.value.as_deref()
                    && val.contains('\0')
                {
                    return Err(ProfileError::Form(plyfold_i18n::tr!(
                        "MCP サーバー「{name}」の環境変数「{var}」の値に NUL 文字は使えません",
                        "Environment variable “{var}” for MCP server “{name}” cannot contain NUL characters",
                        "MCP 服务器“{name}”的环境变量“{var}”的值不能包含 NUL 字符",
                        "El valor de la variable de entorno “{var}” del servidor MCP “{name}” no puede contener caracteres NUL",
                        "O valor da variável de ambiente “{var}” do servidor MCP “{name}” não pode conter caracteres NUL",
                        "La valeur de la variable d'environnement « {var} » du serveur MCP « {name} » ne peut pas contenir de caractères NUL",
                        "MCP 서버 ‘{name}’의 환경 변수 ‘{var}’ 값에는 NUL 문자를 사용할 수 없습니다",
                        "Значение переменной окружения «{var}» для MCP-сервера «{name}» не может содержать символ NUL"
                    )));
                }
                if entry.secret {
                    env_keys.push(var.to_string());
                } else {
                    plain_env.insert(var.to_string(), entry.value.clone().unwrap_or_default());
                }
            }
            Ok(McpServerDef::Stdio { name: name.into(), command: command.into(), args, env: plain_env, env_keys })
        }
        "http" | "sse" => {
            let url = form.url.trim();
            if !crate::mcp_url_ok(url) {
                return Err(ProfileError::Form(plyfold_i18n::tr!(
                    "MCP サーバー「{name}」の URL は https:// で始めてください（http:// はこの機械のサーバーだけ）",
                    "The URL for MCP server “{name}” must start with https:// (http:// only for a server on this machine)",
                    "MCP 服务器“{name}”的 URL 必须以 https:// 开头（http:// 仅限本机的服务器）",
                    "La URL del servidor MCP “{name}” debe empezar con https:// (http:// solo para un servidor en esta máquina)",
                    "A URL do servidor MCP “{name}” deve começar com https:// (http:// apenas para um servidor nesta máquina)",
                    "L'URL du serveur MCP « {name} » doit commencer par https:// (http:// uniquement pour un serveur sur cette machine)",
                    "“{name}” MCP 서버의 URL은 반드시 https://로 시작해야 합니다 (이 서버의 경우 http:// 형태로도 가능합니다).",
                    "URL для сервера MCP “{name}” должен начинаться с https:// (http:// – только для серверов, находящихся на этой машине)."
                )));
            }
            let auth = match form.auth_kind {
                McpAuthKind::None => McpAuthDef::None,
                McpAuthKind::Bearer => {
                    if let Some(raw) = form.bearer_value.as_deref()
                        && !raw.trim().is_empty()
                    {
                        let token = normalize_bearer_token(raw);
                        if token.is_empty() || !valid_http_header_value(token) {
                            return Err(ProfileError::Form(plyfold_i18n::tr!(
                                "MCP サーバー「{name}」の Bearer トークンに改行や制御文字は使えません",
                                "The Bearer token for MCP server “{name}” cannot contain newlines or control characters",
                                "MCP 服务器“{name}”的 Bearer 令牌不能包含换行符或控制字符",
                                "El token Bearer del servidor MCP “{name}” no puede contener saltos de línea ni caracteres de control",
                                "O token Bearer do servidor MCP “{name}” não pode conter quebras de linha ou caracteres de controle",
                                "Le jeton Bearer du serveur MCP « {name} » ne peut pas contenir de retours à la ligne ni de caractères de contrôle",
                                "MCP 서버 ‘{name}’의 Bearer 토큰에는 줄바꿈이나 제어 문자를 사용할 수 없습니다",
                                "Bearer-токен для MCP-сервера «{name}» не может содержать переводы строк и управляющие символы"
                            )));
                        }
                    }
                    McpAuthDef::Bearer
                }
                McpAuthKind::Headers => {
                    if form.headers.is_empty() {
                        return Err(ProfileError::Form(plyfold_i18n::tr!(
                            "MCP サーバー「{name}」のカスタムヘッダーを 1 つ以上入力してください",
                            "Add at least one custom header for MCP server “{name}”",
                            "请为 MCP 服务器“{name}”至少添加一个自定义请求头",
                            "Agrega al menos un encabezado personalizado para el servidor MCP “{name}”",
                            "Adicione pelo menos um cabeçalho personalizado para o servidor MCP “{name}”",
                            "Ajoutez au moins un en-tête personnalisé pour le serveur MCP « {name} »",
                            "MCP 서버 ‘{name}’의 사용자 지정 헤더를 하나 이상 입력하세요",
                            "Добавьте хотя бы один собственный заголовок для MCP-сервера «{name}»"
                        )));
                    }
                    let mut seen_headers = HashSet::new();
                    let mut header_names = Vec::with_capacity(form.headers.len());
                    for header in &form.headers {
                        let hname = header.name.trim();
                        if !valid_http_header_name(hname) {
                            return Err(ProfileError::Form(plyfold_i18n::tr!(
                                "MCP サーバー「{name}」のヘッダー名「{hname}」が不正です",
                                "Invalid HTTP header name “{hname}” for MCP server “{name}”",
                                "MCP 服务器“{name}”的 HTTP 请求头名称“{hname}”无效",
                                "El nombre de encabezado HTTP “{hname}” del servidor MCP “{name}” no es válido",
                                "Nome de cabeçalho HTTP inválido “{hname}” para o servidor MCP “{name}”",
                                "Nom d'en-tête HTTP invalide « {hname} » pour le serveur MCP « {name} »",
                                "MCP 서버 ‘{name}’의 HTTP 헤더 이름 ‘{hname}’이(가) 올바르지 않습니다",
                                "Недопустимое имя HTTP-заголовка «{hname}» для MCP-сервера «{name}»"
                            )));
                        }
                        if forbidden_http_header_name(hname) {
                            return Err(ProfileError::Form(plyfold_i18n::tr!(
                                "MCP サーバー「{name}」のヘッダー「{hname}」は予約されているため指定できません",
                                "HTTP header “{hname}” is reserved and cannot be set for MCP server “{name}”",
                                "HTTP 请求头“{hname}”为保留字段，无法为 MCP 服务器“{name}”设置",
                                "El encabezado HTTP “{hname}” está reservado y no se puede definir en el servidor MCP “{name}”",
                                "O cabeçalho HTTP “{hname}” é reservado e não pode ser definido no servidor MCP “{name}”",
                                "L'en-tête HTTP « {hname} » est réservé et ne peut pas être défini pour le serveur MCP « {name} »",
                                "HTTP 헤더 ‘{hname}’은(는) 예약되어 있어 MCP 서버 ‘{name}’에 지정할 수 없습니다",
                                "HTTP-заголовок «{hname}» зарезервирован и не может быть задан для MCP-сервера «{name}»"
                            )));
                        }
                        if !seen_headers.insert(hname.to_ascii_lowercase()) {
                            return Err(ProfileError::Form(plyfold_i18n::tr!(
                                "MCP サーバー「{name}」のヘッダー「{hname}」が重複しています",
                                "Duplicate HTTP header “{hname}” in MCP server “{name}”",
                                "MCP 服务器“{name}”的 HTTP 请求头“{hname}”重复",
                                "El encabezado HTTP “{hname}” está duplicado en el servidor MCP “{name}”",
                                "O cabeçalho HTTP “{hname}” está duplicado no servidor MCP “{name}”",
                                "L'en-tête HTTP « {hname} » est en double dans le serveur MCP « {name} »",
                                "MCP 서버 ‘{name}’의 HTTP 헤더 ‘{hname}’이(가) 중복되었습니다",
                                "HTTP-заголовок «{hname}» для MCP-сервера «{name}» указан повторно"
                            )));
                        }
                        if let Some(val) = header.value.as_deref()
                            && !val.is_empty()
                            && !valid_http_header_value(val)
                        {
                            return Err(ProfileError::Form(plyfold_i18n::tr!(
                                "MCP サーバー「{name}」のヘッダー「{hname}」の値に改行や制御文字は使えません",
                                "Header “{hname}” for MCP server “{name}” cannot contain newlines or control characters",
                                "MCP 服务器“{name}”的请求头“{hname}”的值不能包含换行符或控制字符",
                                "El valor del encabezado “{hname}” del servidor MCP “{name}” no puede contener saltos de línea ni caracteres de control",
                                "O valor do cabeçalho “{hname}” do servidor MCP “{name}” não pode conter quebras de linha ou caracteres de controle",
                                "La valeur de l'en-tête « {hname} » du serveur MCP « {name} » ne peut pas contenir de retours à la ligne ni de caractères de contrôle",
                                "MCP 서버 ‘{name}’의 헤더 ‘{hname}’ 값에는 줄바꿈이나 제어 문자를 사용할 수 없습니다",
                                "Значение заголовка «{hname}» для MCP-сервера «{name}» не может содержать переводы строк и управляющие символы"
                            )));
                        }
                        header_names.push(hname.to_string());
                    }
                    McpAuthDef::Headers { header_names }
                }
            };
            if form.transport == "http" {
                Ok(McpServerDef::Http { name: name.into(), url: url.into(), auth })
            } else {
                Ok(McpServerDef::Sse { name: name.into(), url: url.into(), auth })
            }
        }
        _ => Err(ProfileError::Form(plyfold_i18n::tr!(
            "MCP サーバー「{name}」の種類が不明です",
            "MCP server “{name}” has an unknown kind",
            "MCP 服务器“{name}”的类型未知",
            "El servidor MCP “{name}” tiene un tipo desconocido",
            "O servidor MCP “{name}” tem um tipo desconhecido",
            "Le serveur MCP « {name} » a un type inconnu",
            "MCP 서버 “{name}”의 종류가 알려지지 않았습니다",
            "Сервер MCP “{name}” имеет неизвестный тип"
        ))),
    }
}

/// Synchronizes MCP secrets in the OS keychain for a saved list of servers.
///
/// Runs in three phases so invalid forms fail before any keychain write, and renames (server,
/// header, env var, or profile rename) migrate values before old entries are cleaned up:
/// 1. Validate forms and resolve every desired write + preserved account.
/// 2. Write all new/migrated secrets to the keychain.
/// 3. Delete old keychain accounts that are no longer referenced (best-effort).
pub fn sync_mcp_secrets(
    old_scope: &McpScope,
    new_scope: &McpScope,
    old_servers: &[McpServerDef],
    forms: &[McpForm],
    secrets: &dyn SecretStore,
) -> Result<(), ProfileError> {
    mcp_servers(forms)?;

    let mut desired_writes: Vec<(String, String)> = Vec::new();
    let mut keep_accounts: HashSet<String> = HashSet::new();

    for form in forms {
        let new_server = form.name.trim();
        let old_server = form.original_name.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(new_server);
        match form.transport.as_str() {
            "http" | "sse" => match form.auth_kind {
                McpAuthKind::None => {}
                McpAuthKind::Bearer => {
                    let new_acct = mcp_bearer_account(new_scope, new_server);
                    let old_acct = mcp_bearer_account(old_scope, old_server);
                    if let Some(raw) = form.bearer_value.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        let token = normalize_bearer_token(raw);
                        if token.is_empty() || !valid_http_header_value(token) {
                            return Err(ProfileError::Form(plyfold_i18n::tr!(
                                "MCP サーバー「{new_server}」の Bearer トークンに改行や制御文字は使えません",
                                "The Bearer token for MCP server “{new_server}” cannot contain newlines or control characters",
                                "MCP 服务器“{new_server}”的 Bearer 令牌不能包含换行符或控制字符",
                                "El token Bearer del servidor MCP “{new_server}” no puede contener saltos de línea ni caracteres de control",
                                "O token Bearer do servidor MCP “{new_server}” não pode conter quebras de linha ou caracteres de controle",
                                "Le jeton Bearer du serveur MCP « {new_server} » ne peut pas contenir de retours à la ligne ni de caractères de contrôle",
                                "MCP 서버 ‘{new_server}’의 Bearer 토큰에는 줄바꿈이나 제어 문자를 사용할 수 없습니다",
                                "Bearer-токен для MCP-сервера «{new_server}» не может содержать переводы строк и управляющие символы"
                            )));
                        }
                        desired_writes.push((new_acct.clone(), token.to_string()));
                        keep_accounts.insert(new_acct);
                    } else if form.bearer_set
                        && let Ok(existing) = secrets.get(&old_acct)
                    {
                        if old_acct != new_acct {
                            desired_writes.push((new_acct.clone(), existing));
                        }
                        keep_accounts.insert(new_acct);
                    } else {
                        return Err(ProfileError::Form(plyfold_i18n::tr!(
                            "MCP サーバー「{new_server}」の Bearer トークンを入力してください",
                            "Enter a Bearer token for MCP server “{new_server}”",
                            "请输入 MCP 服务器“{new_server}”的 Bearer 令牌",
                            "Ingresa un token Bearer para el servidor MCP “{new_server}”",
                            "Insira um token Bearer para o servidor MCP “{new_server}”",
                            "Saisissez un jeton Bearer pour le serveur MCP « {new_server} »",
                            "MCP 서버 ‘{new_server}’의 Bearer 토큰을 입력하세요",
                            "Введите Bearer-токен для MCP-сервера «{new_server}»"
                        )));
                    }
                }
                McpAuthKind::Headers => {
                    for header in &form.headers {
                        let new_hname = header.name.trim();
                        let old_hname = header.original_name.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(new_hname);
                        let new_acct = mcp_header_account(new_scope, new_server, new_hname);
                        let old_acct = mcp_header_account(old_scope, old_server, old_hname);
                        if let Some(val) = header.value.as_deref().filter(|s| !s.is_empty()) {
                            if !valid_http_header_value(val) {
                                return Err(ProfileError::Form(plyfold_i18n::tr!(
                                    "MCP サーバー「{new_server}」のヘッダー「{new_hname}」の値に改行や制御文字は使えません",
                                    "Header “{new_hname}” for MCP server “{new_server}” cannot contain newlines or control characters",
                                    "MCP 服务器“{new_server}”的请求头“{new_hname}”的值不能包含换行符或控制字符",
                                    "El valor del encabezado “{new_hname}” del servidor MCP “{new_server}” no puede contener saltos de línea ni caracteres de control",
                                    "O valor do cabeçalho “{new_hname}” do servidor MCP “{new_server}” não pode conter quebras de linha ou caracteres de controle",
                                    "La valeur de l'en-tête « {new_hname} » du serveur MCP « {new_server} » ne peut pas contenir de retours à la ligne ni de caractères de contrôle",
                                    "MCP 서버 ‘{new_server}’의 헤더 ‘{new_hname}’ 값에는 줄바꿈이나 제어 문자를 사용할 수 없습니다",
                                    "Значение заголовка «{new_hname}» для MCP-сервера «{new_server}» не может содержать переводы строк и управляющие символы"
                                )));
                            }
                            desired_writes.push((new_acct.clone(), val.to_string()));
                            keep_accounts.insert(new_acct);
                        } else if header.has_value
                            && let Ok(existing) = secrets.get(&old_acct)
                        {
                            if old_acct != new_acct {
                                desired_writes.push((new_acct.clone(), existing));
                            }
                            keep_accounts.insert(new_acct);
                        } else {
                            return Err(ProfileError::Form(plyfold_i18n::tr!(
                                "MCP サーバー「{new_server}」のヘッダー「{new_hname}」の値を入力してください",
                                "Enter a value for header “{new_hname}” on MCP server “{new_server}”",
                                "请输入 MCP 服务器“{new_server}”的请求头“{new_hname}”的值",
                                "Ingresa un valor para el encabezado “{new_hname}” del servidor MCP “{new_server}”",
                                "Insira um valor para o cabeçalho “{new_hname}” do servidor MCP “{new_server}”",
                                "Saisissez une valeur pour l'en-tête « {new_hname} » du serveur MCP « {new_server} »",
                                "MCP 서버 ‘{new_server}’의 헤더 ‘{new_hname}’ 값을 입력하세요",
                                "Введите значение заголовка «{new_hname}» для MCP-сервера «{new_server}»"
                            )));
                        }
                    }
                }
            },
            "stdio" => {
                for entry in &form.env {
                    if !entry.secret {
                        continue;
                    }
                    let new_var = entry.name.trim();
                    let old_var = entry.original_name.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(new_var);
                    let new_acct = mcp_env_account(new_scope, new_server, new_var);
                    let old_acct = mcp_env_account(old_scope, old_server, old_var);
                    if let Some(val) = entry.value.as_deref().filter(|s| !s.is_empty()) {
                        desired_writes.push((new_acct.clone(), val.to_string()));
                        keep_accounts.insert(new_acct);
                    } else if entry.has_value
                        && let Ok(existing) = secrets.get(&old_acct)
                    {
                        if old_acct != new_acct {
                            desired_writes.push((new_acct.clone(), existing));
                        }
                        keep_accounts.insert(new_acct);
                    } else {
                        return Err(ProfileError::Form(plyfold_i18n::tr!(
                            "MCP サーバー「{new_server}」の環境変数「{new_var}」の値を入力してください",
                            "Enter a value for environment variable “{new_var}” on MCP server “{new_server}”",
                            "请输入 MCP 服务器“{new_server}”的环境变量“{new_var}”的值",
                            "Ingresa un valor para la variable de entorno “{new_var}” del servidor MCP “{new_server}”",
                            "Insira um valor para a variável de ambiente “{new_var}” do servidor MCP “{new_server}”",
                            "Saisissez une valeur pour la variable d'environnement « {new_var} » du serveur MCP « {new_server} »",
                            "MCP 서버 ‘{new_server}’의 환경 변수 ‘{new_var}’ 값을 입력하세요",
                            "Введите значение переменной окружения «{new_var}» для MCP-сервера «{new_server}»"
                        )));
                    }
                }
            }
            _ => {}
        }
    }

    for (acct, val) in desired_writes {
        secrets.set(&acct, &val)?;
    }

    for server in old_servers {
        for acct in server.secret_accounts(old_scope) {
            if !keep_accounts.contains(&acct) {
                let _ = secrets.delete(&acct);
            }
        }
    }

    Ok(())
}

/// Removes all keychain entries owned by the given MCP server definitions in `scope` (best-effort).
pub fn delete_mcp_secrets(scope: &McpScope, servers: &[McpServerDef], secrets: &dyn SecretStore) {
    for server in servers {
        for acct in server.secret_accounts(scope) {
            let _ = secrets.delete(&acct);
        }
    }
}

/// Keychain account name ("keychain" → "<profile>/<var>", "keychain:<name>" → "<name>")
pub fn key_account(name: &str, def: &ProfileDef) -> Option<(String, String)> {
    let form = describe(name, def);
    let var = key_var(&def.agent, form.auth)?;
    let source = def.keys.get(var)?;
    let account = if source == "keychain" { format!("{name}/{var}") } else { source.strip_prefix("keychain:")?.to_string() };
    Some((var.into(), account))
}

/// Characters allowed in a profile name (it becomes a directory name and a keychain account name)
pub fn validate_name(name: &str, config: &Config) -> Result<(), ProfileError> {
    if name.is_empty() || name.len() > 40 || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(ProfileError::Form(plyfold_i18n::tr!(
            "名前は英数字と - _ だけで、40 文字までにしてください",
            "Use only letters, digits, - and _ in the name, up to 40 characters",
            "名称只能包含字母、数字、- 和 _，且不超过 40 个字符",
            "Usa solo letras, dígitos, - y _ en el nombre, hasta 40 caracteres",
            "Use apenas letras, dígitos, - e _ no nome, com até 40 caracteres",
            "Utilisez uniquement des lettres, des chiffres, - et _ dans le nom, jusqu'à 40 caractères",
            "이름에는 문자, 숫자, 그리고 _만을 사용하세요. 최대 40자까지 입력할 수 있습니다.",
            "Используйте только буквы, цифры, знак \"-\" и пробелы в названии; длина названия не должна превышать 40 символов."
        )));
    }
    if config.agents.contains_key(name) {
        return Err(ProfileError::Form(plyfold_i18n::tr!(
            "'{name}' はエージェントの名前なので使えません",
            "'{name}' is an agent name and cannot be used",
            "'{name}' 是代理的名称，不能使用",
            "'{name}' es el nombre de un agente y no se puede usar",
            "'{name}' é o nome de um agente e não pode ser usado",
            "'{name}' est un nom d'agent et ne peut pas être utilisé",
            "“{name}”은 에이전트 이름이므로 사용할 수 없습니다",
            "‘{name}’ является названием агента и не может использоваться"
        )));
    }
    Ok(())
}

fn read_doc(path: &Path) -> Result<DocumentMut, ProfileError> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    text.parse::<DocumentMut>().map_err(|e| {
        ProfileError::Form(plyfold_i18n::tr!(
            "設定ファイルの形式が不正です: {e}",
            "The config file is malformed: {e}",
            "设置文件格式无效：{e}",
            "El archivo de configuración tiene un formato no válido: {e}",
            "O arquivo de configuração está malformado: {e}",
            "Le fichier de configuration est mal formé : {e}",
            "설정 파일이 잘못된 형태입니다: {e}",
            "Файл конфигурации некорректно сформирован: {e}"
        ))
    })
}

fn write_doc(path: &Path, doc: &DocumentMut) -> Result<(), ProfileError> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // Write to a separate file and then replace, so a crash midway cannot corrupt it
    let tmp = path.with_extension("toml.tmp");
    std::fs::write(&tmp, doc.to_string())?;
    // Profiles name providers and keys' keychain entries: this user only
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(tmp, path)?;
    Ok(())
}

/// Rewrites [profiles.<name>] in config.toml (other sections and comments are kept)
pub fn upsert_profile(path: &Path, name: &str, def: &ProfileDef) -> Result<(), ProfileError> {
    save_profile(path, name, def, None)
}

pub fn save_profile(path: &Path, name: &str, def: &ProfileDef, original: Option<&str>) -> Result<(), ProfileError> {
    let mut doc = read_doc(path)?;
    let value = toml_edit::ser::to_document(def).map_err(|e| ProfileError::Form(e.to_string()))?;
    if !doc.contains_key("profiles") {
        let mut t = toml_edit::Table::new();
        t.set_implicit(true);
        doc["profiles"] = toml_edit::Item::Table(t);
    }
    let profiles = doc["profiles"].as_table_mut().ok_or_else(|| {
        ProfileError::Form(plyfold_i18n::tr!(
            "profiles が表ではありません",
            "profiles is not a table",
            "profiles 不是表",
            "profiles no es una tabla",
            "profiles não é uma tabela",
            "profiles n'est pas une table",
            "프로필은 테이블이 아닙니다",
            "Профили не являются таблицей"
        ))
    })?;
    let mut table = value.as_table().clone();
    for (_, item) in table.iter_mut() {
        if let Some(t) = item.as_table_mut() {
            t.set_implicit(false);
        }
    }
    profiles[name] = toml_edit::Item::Table(table);
    if let Some(old) = original.filter(|old| *old != name) {
        profiles.remove(old);
        if let Some(limits) = doc.get_mut("daily_limits").and_then(toml_edit::Item::as_table_like_mut)
            && let Some(limit) = limits.remove(old)
        {
            limits.insert(name, limit);
        }
    }
    write_doc(path, &doc)
}

/// Writes [agents.<id>] (an agent added from the ACP Registry)
pub fn upsert_agent(path: &Path, id: &str, def: &crate::AgentDef) -> Result<(), ProfileError> {
    let mut doc = read_doc(path)?;
    let value = toml_edit::ser::to_document(def).map_err(|e| ProfileError::Form(e.to_string()))?;
    if !doc.contains_key("agents") {
        let mut t = toml_edit::Table::new();
        t.set_implicit(true);
        doc["agents"] = toml_edit::Item::Table(t);
    }
    let agents = doc["agents"].as_table_mut().ok_or_else(|| {
        ProfileError::Form(plyfold_i18n::tr!(
            "agents が表ではありません",
            "agents is not a table",
            "agents 不是表",
            "agents no es una tabla",
            "agents não é uma tabela",
            "agents n'est pas une table",
            "agents는 테이블이 아닙니다",
            "Агенты не являются таблицей"
        ))
    })?;
    let mut table = value.as_table().clone();
    for (_, item) in table.iter_mut() {
        if let Some(t) = item.as_table_mut() {
            t.set_implicit(false);
        }
    }
    agents[id] = toml_edit::Item::Table(table);
    write_doc(path, &doc)
}

pub fn remove_agent(path: &Path, id: &str) -> Result<(), ProfileError> {
    let mut doc = read_doc(path)?;
    if let Some(a) = doc.get_mut("agents").and_then(|a| a.as_table_mut()) {
        a.remove(id);
    }
    write_doc(path, &doc)
}

pub fn remove_profile(path: &Path, name: &str) -> Result<(), ProfileError> {
    let mut doc = read_doc(path)?;
    if let Some(p) = doc.get_mut("profiles").and_then(|p| p.as_table_mut()) {
        p.remove(name);
    }
    if let Some(limits) = doc.get_mut("daily_limits").and_then(toml_edit::Item::as_table_like_mut) {
        limits.remove(name);
    }
    write_doc(path, &doc)
}

pub fn set_daily_limit(path: &Path, name: &str, limit: &DailyLimit) -> Result<(), ProfileError> {
    limit.validate()?;
    let mut doc = read_doc(path)?;
    if !doc.contains_key("daily_limits") {
        let mut table = toml_edit::Table::new();
        table.set_implicit(true);
        doc["daily_limits"] = toml_edit::Item::Table(table);
    }
    let limits = doc["daily_limits"].as_table_mut().ok_or_else(|| {
        ProfileError::Form(plyfold_i18n::tr!(
            "daily_limits が表ではありません",
            "daily_limits is not a table",
            "daily_limits 不是表",
            "daily_limits no es una tabla",
            "daily_limits não é uma tabela",
            "daily_limits n'est pas une table",
            "daily_limits는 테이블이 아닙니다",
            "daily_limits – это не таблица"
        ))
    })?;
    if limit.is_empty() {
        limits.remove(name);
    } else {
        let value = toml_edit::ser::to_document(limit).map_err(|e| ProfileError::Form(e.to_string()))?;
        limits[name] = toml_edit::Item::Table(value.as_table().clone());
    }
    write_doc(path, &doc)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form(agent: &str, auth: AuthKind, url: Option<&str>) -> ProfileForm {
        ProfileForm {
            name: "p".into(),
            agent: agent.into(),
            label: None,
            auth,
            base_url: url.map(str::to_string),
            isolate: true,
            config_dir: None,
            command: None,
            mcp: Vec::new(),
            fallback: None,
            provider: None,
            model: None,
        }
    }

    #[test]
    fn writes_and_removes_an_agent() {
        let dir = std::env::temp_dir().join(format!("plyfold-agent-edit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        std::fs::write(&path, "# mine\n[profiles.work]\nagent = \"claude\"\n").unwrap();
        let def = crate::AgentDef {
            command: "npx".into(),
            args: vec!["-y".into(), "@qwen-code/qwen-code@0.28.0".into(), "--acp".into()],
            env: Default::default(),
            config_dir_env: None,
            key_envs: vec![],
            name: Some("Qwen Code".into()),
            registry_version: Some("0.28.0".into()),
        };
        upsert_agent(&path, "qwen-code", &def).unwrap();
        let cfg = crate::Config::load(&path).unwrap();
        assert_eq!(cfg.agents["qwen-code"], def);
        assert!(cfg.profiles.contains_key("work"));
        assert!(std::fs::read_to_string(&path).unwrap().starts_with("# mine"));
        remove_agent(&path, "qwen-code").unwrap();
        assert!(!crate::Config::load(&path).unwrap().agents.contains_key("qwen-code"));
    }

    #[test]
    fn round_trips_each_auth() {
        for agent in ["claude", "codex", "opencode", "antigravity-acp"] {
            for (auth, url) in [(AuthKind::Login, None), (AuthKind::Api, None), (AuthKind::Custom, Some("https://gw.example.com/v1"))] {
                let f = form(agent, auth, url);
                let def = to_def(&f, None).unwrap();
                assert_eq!(describe("p", &def), f, "{agent} {auth:?}");
            }
        }
    }

    /// OpenCode keeps a custom provider in opencode.json under a directory of its own (XDG_CONFIG_HOME), and the key
    /// reaches it through the environment, never through the file
    #[test]
    fn opencode_custom_provider_goes_into_its_own_opencode_json() {
        let mut f = form("opencode", AuthKind::Custom, Some("https://gw.example.com/v1"));
        f.model = Some("qwen3-coder".into());
        let def = to_def(&f, None).unwrap();
        assert!(def.isolate, "a custom provider needs a directory of its own");
        assert_eq!(def.keys.get(OPENCODE_PROVIDER_KEY).map(String::as_str), Some("keychain"));
        assert!(!def.keys.contains_key("OPENAI_API_KEY"));
        let text = def.files.get(OPENCODE_CONFIG_FILE).expect("opencode.json is written");
        // The key itself is not in the file
        assert!(!text.contains("sk-"), "{text}");
        assert!(text.contains("{env:OPENCODE_PROVIDER_KEY}"), "{text}");
        let doc: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(doc["provider"]["plyfold"]["options"]["baseURL"], "https://gw.example.com/v1");
        assert_eq!(doc["provider"]["plyfold"]["models"]["qwen3-coder"]["name"], "qwen3-coder");
        // A model is chosen as "<provider>/<model>"
        assert_eq!(doc["model"], "plyfold/qwen3-coder");
        // The form comes back as it was saved
        assert_eq!(describe("p", &def), f);
    }

    /// The official API keeps the usual login directory (no opencode.json), as the other agents do
    #[test]
    fn opencode_api_key_needs_no_config_file() {
        let mut f = form("opencode", AuthKind::Api, None);
        f.isolate = false;
        let def = to_def(&f, None).unwrap();
        assert_eq!(def.keys.get("OPENAI_API_KEY").map(String::as_str), Some("keychain"));
        assert!(def.files.is_empty());
        // A custom provider is the one that forces a directory of its own
        f.auth = AuthKind::Custom;
        f.base_url = Some("https://gw.example.com/v1".into());
        assert!(to_def(&f, None).unwrap().isolate);
    }

    /// A model on its own still gets a file, since OpenCode names models "<provider>/<model>"
    #[test]
    fn opencode_model_alone_is_written() {
        let mut f = form("opencode", AuthKind::Login, None);
        f.model = Some("gpt-6-luna".into());
        let def = to_def(&f, None).unwrap();
        let text = def.files.get(OPENCODE_CONFIG_FILE).expect("opencode.json is written");
        let doc: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(doc["model"], "gpt-6-luna");
        assert!(doc.get("provider").is_none(), "no provider block without a base URL: {text}");
        assert_eq!(describe("p", &def), f);
    }

    #[test]
    fn keeps_fields_the_form_does_not_know() {
        let mut old = to_def(&form("claude", AuthKind::Api, None), None).unwrap();
        old.default_mode = Some("plan".into());
        old.keys.insert("ANTHROPIC_API_KEY".into(), "keychain:shared/KEY".into());
        old.env.insert("FOO".into(), "1".into());
        let new = to_def(&form("claude", AuthKind::Custom, Some("https://gw.example.com")), Some(&old)).unwrap();
        assert_eq!(new.default_mode.as_deref(), Some("plan"));
        assert_eq!(new.env.get("FOO").map(String::as_str), Some("1"));
        assert!(!new.keys.contains_key("ANTHROPIC_API_KEY"));
        assert_eq!(new.keys.get("ANTHROPIC_AUTH_TOKEN").map(String::as_str), Some("keychain"));
        // For the same variable, keep the shared key reference
        let back = to_def(&form("claude", AuthKind::Api, None), Some(&old)).unwrap();
        assert_eq!(back.keys.get("ANTHROPIC_API_KEY").map(String::as_str), Some("keychain:shared/KEY"));
        assert_eq!(key_account("p", &back), Some(("ANTHROPIC_API_KEY".into(), "shared/KEY".into())));
    }

    #[test]
    fn rejects_bad_input() {
        assert!(to_def(&form("claude", AuthKind::Custom, None), None).is_err());
        assert!(to_def(&form("claude", AuthKind::Custom, Some("gw.example.com")), None).is_err());
        let cfg = Config::from_toml("").unwrap();
        assert!(validate_name("work", &cfg).is_ok());
        assert!(validate_name("claude", &cfg).is_err());
        assert!(validate_name("../x", &cfg).is_err());
    }

    #[test]
    fn mcp_survives_a_save_and_rejects_a_bad_row() {
        let mut f = form("claude", AuthKind::Login, None);
        f.mcp = vec![
            McpForm { transport: "stdio".into(), name: "files".into(), command: "npx".into(), args: vec!["-y".into(), "srv".into()], ..Default::default() },
            McpForm { transport: "http".into(), name: "docs".into(), url: "https://example.invalid/mcp".into(), ..Default::default() },
        ];
        let def = to_def(&f, None).unwrap();
        assert_eq!(describe("p", &def), f);
        let dir = std::env::temp_dir().join(format!("plyfold-mcp-edit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        upsert_profile(&path, "p", &def).unwrap();
        let loaded = crate::Config::load(&path).unwrap();
        assert_eq!(loaded.profiles["p"].mcp, def.mcp);

        f.mcp.push(McpForm { transport: "sse".into(), name: "docs".into(), url: "https://example.invalid/sse".into(), ..Default::default() });
        assert!(to_def(&f, None).is_err());
        f.mcp.pop();
        f.mcp[1].url = "example.invalid".into();
        assert!(to_def(&f, None).is_err());
    }

    #[test]
    fn keeps_the_provider_only_for_a_custom_endpoint() {
        let mut f = form("claude", AuthKind::Custom, Some("https://api.openkodo.dev"));
        f.provider = Some("openkodo".into());
        let def = to_def(&f, None).unwrap();
        assert_eq!(def.provider.as_deref(), Some("openkodo"));
        assert_eq!(describe("p", &def).provider.as_deref(), Some("openkodo"));
        // Switching to the agent's own login drops it
        f.auth = AuthKind::Login;
        f.base_url = None;
        assert_eq!(to_def(&f, Some(&def)).unwrap().provider, None);
    }

    #[test]
    fn edits_file_and_keeps_comments() {
        let dir = std::env::temp_dir().join(format!("plyfold-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        std::fs::write(&path, "# hand-written note\n[profiles.keep]\nagent = \"claude\"\n").unwrap();
        let def = to_def(&form("codex", AuthKind::Custom, Some("https://gw.example.com/v1")), None).unwrap();
        upsert_profile(&path, "proxy", &def).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("# hand-written note"));
        let cfg = Config::load(&path).unwrap();
        assert_eq!(cfg.profiles["proxy"], def);
        assert!(cfg.profiles.contains_key("keep"));
        remove_profile(&path, "proxy").unwrap();
        let cfg = Config::load(&path).unwrap();
        assert!(!cfg.profiles.contains_key("proxy"));
        assert!(cfg.profiles.contains_key("keep"));
    }

    #[test]
    fn daily_limits_persist_for_defaults_and_follow_a_named_profile() {
        let dir = std::env::temp_dir().join(format!("plyfold-daily-limit-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        let def = to_def(&form("claude", AuthKind::Login, None), None).unwrap();
        upsert_profile(&path, "old", &def).unwrap();
        let limit = DailyLimit { tokens: Some(5_000), cost: Some(crate::DailyCostLimit { amount: 1.25, currency: "USD".into() }) };
        set_daily_limit(&path, "claude", &limit).unwrap();
        set_daily_limit(&path, "old", &limit).unwrap();
        save_profile(&path, "new", &def, Some("old")).unwrap();
        let cfg = Config::load(&path).unwrap();
        assert_eq!(cfg.daily_limits.get("claude"), Some(&limit));
        assert_eq!(cfg.daily_limits.get("new"), Some(&limit));
        assert!(!cfg.daily_limits.contains_key("old"));
        assert!(set_daily_limit(&path, "new", &DailyLimit { tokens: Some(0), cost: None }).is_err());
        assert!(
            set_daily_limit(&path, "new", &DailyLimit { tokens: None, cost: Some(crate::DailyCostLimit { amount: f64::INFINITY, currency: "USD".into() }) })
                .is_err()
        );
        remove_profile(&path, "new").unwrap();
        set_daily_limit(&path, "claude", &DailyLimit::default()).unwrap();
        assert!(Config::load(&path).unwrap().daily_limits.is_empty());
    }

    #[test]
    fn a_model_name_reaches_every_choice_and_comes_back() {
        let mut f = form("claude", AuthKind::Custom, Some("https://llm.example.com/api"));
        f.model = Some("router-x".into());
        let def = to_def(&f, None).unwrap();
        for v in CLAUDE_MODEL_VARS {
            assert_eq!(def.env.get(v).map(String::as_str), Some("router-x"), "{v}");
        }
        assert_eq!(describe("p", &def).model.as_deref(), Some("router-x"));
        // Cleared: the variables go
        f.model = None;
        let def = to_def(&f, Some(&def)).unwrap();
        assert!(CLAUDE_MODEL_VARS.iter().all(|v| !def.env.contains_key(*v)));

        let mut c = form("codex", AuthKind::Custom, Some("https://llm.example.com/v1"));
        c.model = Some("router-y".into());
        let def = to_def(&c, None).unwrap();
        let toml = &def.files["config.toml"];
        assert!(toml.contains("model = \"router-y\"") && toml.contains("base_url"));
        assert_eq!(describe("p", &def).model.as_deref(), Some("router-y"));
        assert_eq!(describe("p", &def).base_url.as_deref(), Some("https://llm.example.com/v1"));

        c.model = Some("bad name".into());
        assert!(to_def(&c, None).is_err());
    }

    #[test]
    fn shared_mcp_servers_round_trip_beside_profiles() {
        let dir = std::env::temp_dir().join(format!("plyfold-shared-mcp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("config.toml");
        upsert_profile(&path, "p", &to_def(&form("claude", AuthKind::Login, None), None).unwrap()).unwrap();
        let servers = mcp_servers(&[
            McpForm { transport: "http".into(), name: "docs".into(), url: "https://mcp.example.com/docs".into(), ..Default::default() },
            McpForm { transport: "stdio".into(), name: "fs".into(), command: "mcp-fs".into(), args: vec!["--ro".into()], ..Default::default() },
        ])
        .unwrap();
        set_shared_mcp(&path, &servers).unwrap();
        let cfg = Config::load(&path).unwrap();
        assert_eq!(cfg.mcp, servers);
        assert!(cfg.profiles.contains_key("p"), "profiles are kept");
        set_shared_mcp(&path, &[]).unwrap();
        assert!(Config::load(&path).unwrap().mcp.is_empty());
        let dup = McpForm { transport: "http".into(), name: "docs".into(), url: "https://a.example.com".into(), ..Default::default() };
        assert!(mcp_servers(&[dup.clone(), dup]).is_err());
    }

    /// A URL that ends in /messages is Anthropic's format: OpenCode gets the Anthropic SDK with the base before /messages
    #[test]
    fn opencode_anthropic_format_gateway_uses_the_anthropic_sdk() {
        let mut f = form("opencode", AuthKind::Custom, Some("https://gw.example.com/v1/messages"));
        f.model = Some("m".into());
        let def = to_def(&f, None).unwrap();
        let doc: serde_json::Value = serde_json::from_str(def.files.get(OPENCODE_CONFIG_FILE).unwrap()).unwrap();
        assert_eq!(doc["provider"]["plyfold"]["npm"], "@ai-sdk/anthropic");
        assert_eq!(doc["provider"]["plyfold"]["options"]["baseURL"], "https://gw.example.com/v1");
        // The form shows what was typed
        assert_eq!(describe("p", &def), f);
    }

    #[test]
    fn mcp_static_auth_validation_and_toml_never_stores_secrets() {
        let dir = std::env::temp_dir().join(format!("plyfold-mcp-auth-toml-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("config.toml");

        let forms = vec![
            McpForm {
                transport: "http".into(),
                name: "gh".into(),
                url: "https://api.githubcopilot.com/mcp/".into(),
                auth_kind: McpAuthKind::Bearer,
                bearer_value: Some("Bearer ghp_super_secret_token".into()),
                ..Default::default()
            },
            McpForm {
                transport: "sse".into(),
                name: "custom".into(),
                url: "https://mcp.example.com/sse".into(),
                auth_kind: McpAuthKind::Headers,
                headers: vec![McpHeaderForm { name: "X-API-Key".into(), value: Some("hdr_secret_value".into()), ..Default::default() }],
                ..Default::default()
            },
            McpForm {
                transport: "stdio".into(),
                name: "local".into(),
                command: "npx".into(),
                args: vec!["-y".into(), "server".into()],
                env: vec![
                    McpEnvForm { name: "LOG_LEVEL".into(), secret: false, has_value: true, value: Some("debug".into()), original_name: None },
                    McpEnvForm { name: "API_TOKEN".into(), secret: true, has_value: false, value: Some("env_secret_value".into()), original_name: None },
                ],
                ..Default::default()
            },
        ];

        let servers = mcp_servers(&forms).unwrap();
        set_shared_mcp(&path, &servers).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("ghp_super_secret_token"), "bearer token must not appear in config.toml: {text}");
        assert!(!text.contains("hdr_secret_value"), "header secret must not appear in config.toml: {text}");
        assert!(!text.contains("env_secret_value"), "secret env must not appear in config.toml: {text}");
        assert!(text.contains("LOG_LEVEL"), "plain env key should be in config.toml: {text}");
        assert!(text.contains("debug"), "plain env value should be in config.toml: {text}");
        assert!(text.contains("API_TOKEN"), "secret env key name should be in config.toml: {text}");

        let cfg = Config::load(&path).unwrap();
        assert_eq!(cfg.mcp, servers);

        // Forbidden header (case-insensitive)
        assert!(
            mcp_servers(&[McpForm {
                transport: "http".into(),
                name: "bad".into(),
                url: "https://mcp.example.com".into(),
                auth_kind: McpAuthKind::Headers,
                headers: vec![McpHeaderForm { name: "Host".into(), value: Some("evil".into()), ..Default::default() }],
                ..Default::default()
            }])
            .is_err()
        );
        // Duplicate headers (case-insensitive)
        assert!(
            mcp_servers(&[McpForm {
                transport: "http".into(),
                name: "dup".into(),
                url: "https://mcp.example.com".into(),
                auth_kind: McpAuthKind::Headers,
                headers: vec![
                    McpHeaderForm { name: "X-Key".into(), value: Some("a".into()), ..Default::default() },
                    McpHeaderForm { name: "x-key".into(), value: Some("b".into()), ..Default::default() },
                ],
                ..Default::default()
            }])
            .is_err()
        );
        // Empty headers list
        assert!(
            mcp_servers(&[McpForm {
                transport: "http".into(),
                name: "empty".into(),
                url: "https://mcp.example.com".into(),
                auth_kind: McpAuthKind::Headers,
                ..Default::default()
            }])
            .is_err()
        );
        // CRLF in header value
        assert!(
            mcp_servers(&[McpForm {
                transport: "http".into(),
                name: "crlf".into(),
                url: "https://mcp.example.com".into(),
                auth_kind: McpAuthKind::Headers,
                headers: vec![McpHeaderForm { name: "X-Key".into(), value: Some("abc\r\nEvil: 1".into()), ..Default::default() }],
                ..Default::default()
            }])
            .is_err()
        );
        // Forbidden stdio env var (LD_PRELOAD, DYLD_INSERT_LIBRARIES, PATH, NODE_OPTIONS)
        for forbidden in ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PATH", "NODE_OPTIONS"] {
            assert!(
                mcp_servers(&[McpForm {
                    transport: "stdio".into(),
                    name: "badenv".into(),
                    command: "cmd".into(),
                    env: vec![McpEnvForm { name: forbidden.into(), secret: false, value: Some("x".into()), ..Default::default() }],
                    ..Default::default()
                }])
                .is_err(),
                "{forbidden} must be rejected"
            );
        }
        // Duplicate stdio env var across plain and secret
        assert!(
            mcp_servers(&[McpForm {
                transport: "stdio".into(),
                name: "dupenv".into(),
                command: "cmd".into(),
                env: vec![
                    McpEnvForm { name: "TOKEN".into(), secret: false, value: Some("a".into()), ..Default::default() },
                    McpEnvForm { name: "TOKEN".into(), secret: true, value: Some("b".into()), ..Default::default() },
                ],
                ..Default::default()
            }])
            .is_err()
        );
    }

    #[test]
    fn sync_mcp_secrets_handles_create_hydrate_rename_toggle_and_delete() {
        let store = crate::MemoryStore::default();
        let scope = McpScope::Shared;

        // 1. Create Bearer, Headers, and mixed plain/secret Stdio servers
        let initial_forms = vec![
            McpForm {
                transport: "http".into(),
                name: "gh".into(),
                url: "https://api.githubcopilot.com/mcp/".into(),
                auth_kind: McpAuthKind::Bearer,
                bearer_value: Some("Bearer ghp_initial_12345".into()),
                ..Default::default()
            },
            McpForm {
                transport: "sse".into(),
                name: "docs".into(),
                url: "https://docs.example.com/sse".into(),
                auth_kind: McpAuthKind::Headers,
                headers: vec![McpHeaderForm { name: "X-Api-Key".into(), value: Some("key_abc_999".into()), ..Default::default() }],
                ..Default::default()
            },
            McpForm {
                transport: "stdio".into(),
                name: "db".into(),
                command: "mcp-db".into(),
                env: vec![
                    McpEnvForm { name: "DB_HOST".into(), secret: false, has_value: true, value: Some("localhost".into()), original_name: None },
                    McpEnvForm { name: "DB_PASS".into(), secret: true, has_value: false, value: Some("pw_secret_42".into()), original_name: None },
                ],
                ..Default::default()
            },
        ];
        sync_mcp_secrets(&scope, &scope, &[], &initial_forms, &store).unwrap();
        let servers = mcp_servers(&initial_forms).unwrap();

        // Bearer prefix stripped on save
        assert_eq!(store.get(&mcp_bearer_account(&scope, "gh")).unwrap(), "ghp_initial_12345");
        assert_eq!(store.get(&mcp_header_account(&scope, "docs", "X-Api-Key")).unwrap(), "key_abc_999");
        assert_eq!(store.get(&mcp_env_account(&scope, "db", "DB_PASS")).unwrap(), "pw_secret_42");
        assert!(store.get(&mcp_env_account(&scope, "db", "DB_HOST")).is_err());

        // 2. Hydrate for UI: flags are true, secret values are NEVER returned, plain values ARE returned
        let hydrated: Vec<McpForm> = servers.iter().map(|s| mcp_form_with_secrets(s, &scope, &store)).collect();
        assert!(hydrated[0].bearer_set);
        assert_eq!(hydrated[0].bearer_value, None);
        assert_eq!(hydrated[0].original_name.as_deref(), Some("gh"));
        assert!(hydrated[1].headers[0].has_value);
        assert_eq!(hydrated[1].headers[0].value, None);
        assert_eq!(hydrated[2].env[0].name, "DB_HOST");
        assert!(!hydrated[2].env[0].secret);
        assert_eq!(hydrated[2].env[0].value.as_deref(), Some("localhost"));
        assert_eq!(hydrated[2].env[1].name, "DB_PASS");
        assert!(hydrated[2].env[1].secret);
        assert!(hydrated[2].env[1].has_value);
        assert_eq!(hydrated[2].env[1].value, None);

        // 3. Rename server + rename header + toggle DB_HOST plain->secret + toggle DB_PASS secret->plain + migrate profile scope
        let mut renamed = hydrated.clone();
        renamed[0].name = "github".into(); // bearer preserved without re-typing
        renamed[1].headers[0].name = "X-Token".into(); // header renamed & preserved
        renamed[2].env[0].secret = true; // DB_HOST: plain -> secret (keeps value "localhost" -> moves to keychain)
        renamed[2].env[1].secret = false; // DB_PASS: secret -> plain (user supplies new plain value; old secret cleaned up)
        renamed[2].env[1].value = Some("non_secret_dev".into());

        let profile_scope = McpScope::Profile("work".into());
        sync_mcp_secrets(&scope, &profile_scope, &servers, &renamed, &store).unwrap();
        let renamed_servers = mcp_servers(&renamed).unwrap();

        assert_eq!(store.get(&mcp_bearer_account(&profile_scope, "github")).unwrap(), "ghp_initial_12345");
        assert_eq!(store.get(&mcp_header_account(&profile_scope, "docs", "X-Token")).unwrap(), "key_abc_999");
        assert_eq!(store.get(&mcp_env_account(&profile_scope, "db", "DB_HOST")).unwrap(), "localhost");
        // Old accounts deleted
        assert!(store.get(&mcp_bearer_account(&scope, "gh")).is_err());
        assert!(store.get(&mcp_header_account(&scope, "docs", "X-Api-Key")).is_err());
        assert!(store.get(&mcp_env_account(&scope, "db", "DB_PASS")).is_err());
        assert!(store.get(&mcp_env_account(&profile_scope, "db", "DB_PASS")).is_err());

        // 4. Missing token on brand new Bearer server errors without modifying keychain
        let mut bad = renamed.clone();
        bad.push(McpForm {
            transport: "http".into(),
            name: "missing".into(),
            url: "https://missing.example.com".into(),
            auth_kind: McpAuthKind::Bearer,
            ..Default::default()
        });
        assert!(sync_mcp_secrets(&profile_scope, &profile_scope, &renamed_servers, &bad, &store).is_err());
        assert_eq!(store.get(&mcp_bearer_account(&profile_scope, "github")).unwrap(), "ghp_initial_12345");

        // 5. Delete profile cleans up all secrets
        delete_mcp_secrets(&profile_scope, &renamed_servers, &store);
        assert!(store.get(&mcp_bearer_account(&profile_scope, "github")).is_err());
        assert!(store.get(&mcp_header_account(&profile_scope, "docs", "X-Token")).is_err());
        assert!(store.get(&mcp_env_account(&profile_scope, "db", "DB_HOST")).is_err());
    }

    #[test]
    fn sync_mcp_secrets_handles_rename_name_reuse_and_auth_kind_switch_cleanup() {
        let store = crate::MemoryStore::default();
        let scope = McpScope::Shared;

        // Start with server "a" (Bearer)
        let first = vec![McpForm {
            transport: "http".into(),
            name: "a".into(),
            url: "https://a.example.com".into(),
            auth_kind: McpAuthKind::Bearer,
            bearer_value: Some("secret_old_a".into()),
            ..Default::default()
        }];
        sync_mcp_secrets(&scope, &scope, &[], &first, &store).unwrap();
        let first_defs = mcp_servers(&first).unwrap();

        // Simultaneously rename "a" -> "b" (preserving old secret) AND add a brand-new server named "a"
        let mut hydrated_a = mcp_form_with_secrets(&first_defs[0], &scope, &store);
        hydrated_a.name = "b".into();
        let new_a = McpForm {
            transport: "http".into(),
            name: "a".into(),
            url: "https://new-a.example.com".into(),
            auth_kind: McpAuthKind::Bearer,
            bearer_value: Some("secret_new_a".into()),
            ..Default::default()
        };
        let second = vec![hydrated_a, new_a];
        sync_mcp_secrets(&scope, &scope, &first_defs, &second, &store).unwrap();
        let second_defs = mcp_servers(&second).unwrap();
        assert_eq!(store.get(&mcp_bearer_account(&scope, "b")).unwrap(), "secret_old_a");
        assert_eq!(store.get(&mcp_bearer_account(&scope, "a")).unwrap(), "secret_new_a");

        // Switch "b" from Bearer -> Headers (2 headers), and "a" from Bearer -> None
        let mut b_headers = mcp_form_with_secrets(&second_defs[0], &scope, &store);
        b_headers.auth_kind = McpAuthKind::Headers;
        b_headers.headers = vec![
            McpHeaderForm { name: "X-One".into(), value: Some("val1".into()), ..Default::default() },
            McpHeaderForm { name: "X-Two".into(), value: Some("val2".into()), ..Default::default() },
        ];
        let mut a_none = mcp_form_with_secrets(&second_defs[1], &scope, &store);
        a_none.auth_kind = McpAuthKind::None;
        let third = vec![b_headers, a_none];
        sync_mcp_secrets(&scope, &scope, &second_defs, &third, &store).unwrap();
        let third_defs = mcp_servers(&third).unwrap();
        assert!(store.get(&mcp_bearer_account(&scope, "b")).is_err(), "old bearer on b must be cleaned up");
        assert!(store.get(&mcp_bearer_account(&scope, "a")).is_err(), "old bearer on a must be cleaned up");
        assert_eq!(store.get(&mcp_header_account(&scope, "b", "X-One")).unwrap(), "val1");
        assert_eq!(store.get(&mcp_header_account(&scope, "b", "X-Two")).unwrap(), "val2");

        // Remove header X-Two -> its keychain entry must be deleted while X-One stays
        let mut b_one = mcp_form_with_secrets(&third_defs[0], &scope, &store);
        b_one.headers.retain(|h| h.name == "X-One");
        sync_mcp_secrets(&scope, &scope, &third_defs, &[b_one], &store).unwrap();
        assert_eq!(store.get(&mcp_header_account(&scope, "b", "X-One")).unwrap(), "val1");
        assert!(store.get(&mcp_header_account(&scope, "b", "X-Two")).is_err());
    }

    #[test]
    fn legacy_mcp_toml_without_auth_or_env_fields_loads_cleanly() {
        let cfg = Config::from_toml(
            r#"
[[mcp]]
transport = "stdio"
name = "legacy-stdio"
command = "npx"
args = ["-y", "srv"]

[[mcp]]
transport = "http"
name = "legacy-http"
url = "https://mcp.example.com"
"#,
        )
        .unwrap();
        assert_eq!(cfg.mcp.len(), 2);
        let forms: Vec<McpForm> = cfg.mcp.iter().map(McpForm::from).collect();
        assert!(forms[0].env.is_empty());
        assert_eq!(forms[1].auth_kind, McpAuthKind::None);
        assert!(!forms[1].bearer_set);
        assert!(forms[1].headers.is_empty());
    }
}
