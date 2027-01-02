//! A simplified profile form for editing from the UI, and rewriting config.toml
//!
//! The UI deals with auth kind, base URL, dedicated directory and MCP servers.
//! Per-agent env var names and the contents of Codex's config.toml are decided here.
//! Hand-written fields (default_mode, links, ...) survive a save. MCP servers are edited in the form,
//! so a save writes the list the form is showing.

mod mcp;

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use toml_edit::DocumentMut;

use crate::{Config, DailyLimit, ProfileDef, ProfileError};

pub use mcp::{McpAuthKind, McpEnvForm, McpForm, McpHeaderForm, delete_mcp_secrets, mcp_form_with_secrets, mcp_servers, set_shared_mcp, sync_mcp_secrets};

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

/// The variable whose JSON an agent merges over its own config: the model goes there, so the profile keeps the usual
/// config directory and its sign-in
fn config_var(agent: &str) -> Option<&'static str> {
    match agent {
        "codex" => Some("CODEX_CONFIG"),
        "opencode" => Some("OPENCODE_CONFIG_CONTENT"),
        _ => None,
    }
}

fn env_config(env: &BTreeMap<String, String>, var: &str) -> Option<serde_json::Map<String, serde_json::Value>> {
    serde_json::from_str(env.get(var)?).ok()
}

fn env_model(def: &ProfileDef) -> Option<String> {
    env_config(&def.env, config_var(&def.agent)?)?.get("model")?.as_str().map(str::to_string)
}

/// Sets or removes the model in the variable's JSON, keeping what else was written there by hand
fn set_env_model(env: &mut BTreeMap<String, String>, var: &str, model: Option<&str>) {
    let mut config = env_config(env, var).unwrap_or_default();
    match model {
        Some(m) => {
            config.insert("model".into(), m.into());
        }
        None if config.remove("model").is_none() => return,
        None => {}
    }
    if config.is_empty() {
        env.remove(var);
    } else {
        env.insert(var.into(), serde_json::Value::Object(config).to_string());
    }
}

/// Codex's config.toml: the custom provider and the model (when one is set)
fn codex_toml(base_url: &str, model: Option<&str>) -> String {
    let mut doc: DocumentMut = codex_provider_toml(base_url).parse().unwrap_or_default();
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

fn opencode_json(url: &str, model: Option<&str>) -> String {
    let mut doc = serde_json::Map::new();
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
        // Models are chosen as "<provider>/<model>"
        doc.insert("model".into(), serde_json::Value::String(format!("plyfold/{m}")));
    }
    provider.insert("models".into(), serde_json::Value::Object(models));
    let mut providers = serde_json::Map::new();
    providers.insert("plyfold".into(), serde_json::Value::Object(provider));
    doc.insert("provider".into(), serde_json::Value::Object(providers));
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
        // Without a base URL, a custom key marks a custom provider only where there is no official API key: a hand-written
        // profile may set the endpoint elsewhere. (Antigravity has one variable for both keys)
        Some(s) if def.keys.contains_key(s.custom_key) && (base(s.custom_base).is_some() || !def.keys.contains_key(s.api_key)) => {
            (AuthKind::Custom, base(s.custom_base))
        }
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
            // Profiles saved before 0.33.2 have the model alone in a config file
            "codex" => env_model(def).or_else(|| codex_model(&def.files)),
            "opencode" => env_model(def).or_else(|| opencode_parts(&def.files).1),
            _ => None,
        },
    }
}

/// The same profile with another model, or `None` when it has no custom endpoint the form knows (one written by hand may
/// hold what the form would drop). Its MCP servers stay as they are: the form does not carry their secrets
pub fn with_model(name: &str, def: &ProfileDef, model: &str) -> Result<Option<ProfileDef>, ProfileError> {
    let form = describe(name, def);
    if form.auth != AuthKind::Custom {
        return Ok(None);
    }
    let mut changed = to_def(&ProfileForm { model: Some(model.into()), ..form }, Some(def))?;
    changed.mcp = def.mcp.clone();
    Ok(Some(changed))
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
    let before = existing.filter(|_| !changed_agent).map(|d| describe(&form.name, d));
    let url = form.base_url.as_deref().map(str::trim).filter(|u| !u.is_empty());
    // A custom key without a base URL is only kept, never made: a forgotten URL would send the key to the official API
    let hand_written = url.is_none() && form.auth == AuthKind::Custom && before.as_ref().is_some_and(|b| b.auth == AuthKind::Custom && b.base_url.is_none());
    let same_auth = before.is_some_and(|b| b.auth == form.auth);
    let old_keys = std::mem::take(&mut def.keys);
    let keep_source = |var: &str| old_keys.get(var).filter(|_| !changed_agent).cloned().unwrap_or_else(|| "keychain".into());
    for (k, v) in &old_keys {
        // Another key written by hand stays while the way to connect does
        if same_auth || !all_key_vars.contains(&k.as_str()) {
            def.keys.insert(k.clone(), v.clone());
        }
    }
    for v in all_base_vars.iter().chain(&CLAUDE_MODEL_VARS).chain(&[GEMINI_MODEL_VAR]) {
        def.env.remove(*v);
    }
    for var in ["codex", "opencode"].into_iter().filter_map(config_var) {
        set_env_model(&mut def.env, var, None);
    }
    let model = form.model.as_deref().map(str::trim).filter(|m| !m.is_empty());
    if let Some(m) = model
        && (m.len() > 200 || m.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"' || c == '\\'))
    {
        return Err(ProfileError::Form(plyfold_i18n::tr!(
            "モデル名に空白と引用符は使用できません",
            "A model name has no spaces or quotes",
            "模型名称不能包含空格或引号",
            "El nombre del modelo no puede tener espacios ni comillas",
            "O nome do modelo não pode conter espaços ou aspas",
            "Le nom du modèle ne peut pas contenir d'espaces ni de guillemets",
            "모델 이름에는 공백이나 인용문이 없습니다",
            "Название модели не должно содержать пробелов или скобок"
        )));
    }
    if (def.agent == "codex" && !hand_written) || changed_agent {
        def.files.remove("config.toml");
    }
    if (def.agent == "opencode" && !hand_written) || changed_agent {
        def.files.remove(OPENCODE_CONFIG_FILE);
    }

    if let (Some(s), Some(var)) = (s, key_var(&form.agent, form.auth)) {
        def.keys.insert(var.into(), keep_source(var));
        if form.auth == AuthKind::Custom && !hand_written {
            let url = url.ok_or_else(|| {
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
                    "ベース URL は http:// または https:// で始まる必要があります",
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
                        def.files.insert(OPENCODE_CONFIG_FILE.into(), opencode_json(url, model));
                    } else {
                        def.files.insert("config.toml".into(), codex_toml(url, model));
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
            // A custom provider's config file already has it
            agent if form.auth != AuthKind::Custom || hand_written => {
                if let Some(var) = config_var(agent) {
                    set_env_model(&mut def.env, var, Some(m));
                }
            }
            _ => {}
        }
    }
    if config_dir.is_some() && def.isolate {
        // A custom provider written for Codex or OpenCode lives in a directory of Plyfold's own
        return Err(ProfileError::Form(plyfold_i18n::tr!(
            "このプロファイルの設定は専用ディレクトリに保存されるため、既存の設定ディレクトリとは併用できません",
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
            "名前は、英数字と - _ を使用して 40 文字以内で入力してください",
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
            "'{name}' はエージェント名と重複するため使用できません",
            "'{name}' is an agent name and cannot be used",
            "'{name}' 是智能体的名称，不能使用",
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
            "profiles がテーブルではありません",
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
            "agents がテーブルではありません",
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

/// The agents written in the file itself: those added from the ACP Registry or by hand, and built-in ones whose
/// definition the file replaces (a missing file has none)
pub fn file_agents(path: &Path) -> Result<Vec<String>, ProfileError> {
    let doc = read_doc(path)?;
    Ok(doc.get("agents").and_then(|a| a.as_table_like()).map(|t| t.iter().map(|(k, _)| k.to_string()).collect()).unwrap_or_default())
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
            "daily_limits がテーブルではありません",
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

    #[test]
    fn a_model_alone_keeps_the_usual_config_directory() {
        for (agent, var) in [("codex", "CODEX_CONFIG"), ("opencode", "OPENCODE_CONFIG_CONTENT")] {
            let mut f = form(agent, AuthKind::Login, None);
            f.model = Some("gpt-6-luna".into());
            f.isolate = false;
            let def = to_def(&f, None).unwrap();
            assert!(!def.isolate && def.files.is_empty(), "{agent}");
            assert_eq!(def.env.get(var).map(String::as_str), Some(r#"{"model":"gpt-6-luna"}"#));
            assert_eq!(describe("p", &def), f);

            // An existing config directory goes with a model too
            f.config_dir = Some("/x/work".into());
            assert_eq!(describe("p", &to_def(&f, Some(&def)).unwrap()), f);

            f.model = None;
            assert!(!to_def(&f, Some(&def)).unwrap().env.contains_key(var), "{agent}");
        }
    }

    #[test]
    fn a_model_keeps_the_rest_of_a_hand_written_config_variable() {
        let mut old = to_def(&form("codex", AuthKind::Api, None), None).unwrap();
        old.env.insert("CODEX_CONFIG".into(), r#"{"service_tier":"flex"}"#.into());
        let mut f = describe("p", &old);
        f.model = Some("m".into());
        let set = to_def(&f, Some(&old)).unwrap();
        let config: serde_json::Value = serde_json::from_str(&set.env["CODEX_CONFIG"]).unwrap();
        assert_eq!(config, serde_json::json!({"model": "m", "service_tier": "flex"}));
        f.model = None;
        assert_eq!(to_def(&f, Some(&set)).unwrap().env, old.env);
    }

    /// Saved before 0.33.2: the model alone in a config file, in a directory of the profile's own
    #[test]
    fn an_older_profile_keeps_its_model_and_can_go_back_to_the_usual_directory() {
        for (agent, file, text) in [("codex", "config.toml", "model = \"m\"\n"), ("opencode", OPENCODE_CONFIG_FILE, r#"{"model":"m"}"#)] {
            let old = ProfileDef { agent: agent.into(), isolate: true, files: BTreeMap::from([(file.into(), text.into())]), ..Default::default() };
            let mut f = describe("p", &old);
            assert_eq!((f.model.as_deref(), f.isolate), (Some("m"), true), "{agent}");
            assert!(to_def(&f, Some(&old)).unwrap().isolate, "{agent}: saving again does not move it");
            f.isolate = false;
            let def = to_def(&f, Some(&old)).unwrap();
            assert!(!def.isolate && def.files.is_empty(), "{agent}");
            assert_eq!(describe("p", &def).model.as_deref(), Some("m"));
        }
    }

    /// A hand-written profile may carry only the custom key. Saving the form must keep that key
    #[test]
    fn a_hand_written_custom_key_survives_a_form_save() {
        for (agent, var) in [("claude", "ANTHROPIC_AUTH_TOKEN"), ("codex", CODEX_PROVIDER_KEY), ("opencode", OPENCODE_PROVIDER_KEY)] {
            let old = ProfileDef { agent: agent.into(), keys: BTreeMap::from([(var.into(), "keychain:proxy/KEY".into())]), ..Default::default() };
            let form = describe("p", &old);
            assert_eq!((form.auth, form.base_url.as_deref()), (AuthKind::Custom, None), "{agent}");
            assert_eq!(key_account("p", &old), Some((var.into(), "proxy/KEY".into())), "{agent}");
            let saved = to_def(&form, Some(&old)).unwrap();
            assert_eq!(saved.keys.get(var).map(String::as_str), Some("keychain:proxy/KEY"), "{agent}");
            assert_eq!(describe("p", &saved), form, "{agent}");
        }
        // Antigravity uses the same variable for the official API key: without a base URL it stays Api
        let gemini = ProfileDef { agent: "antigravity-acp".into(), keys: BTreeMap::from([("GEMINI_API_KEY".into(), "keychain".into())]), ..Default::default() };
        assert_eq!(describe("p", &gemini).auth, AuthKind::Api);
        assert_eq!(to_def(&describe("p", &gemini), Some(&gemini)).unwrap().keys.get("GEMINI_API_KEY").map(String::as_str), Some("keychain"));
    }

    /// Only a profile that already had no base URL may go without one: anything else is a URL someone forgot
    #[test]
    fn a_custom_provider_needs_a_base_url_unless_written_by_hand_without() {
        for agent in ["claude", "codex", "opencode", "antigravity-acp"] {
            let no_url = form(agent, AuthKind::Custom, None);
            assert!(to_def(&no_url, None).is_err(), "{agent}: new");
            let api = to_def(&form(agent, AuthKind::Api, None), None).unwrap();
            assert!(to_def(&no_url, Some(&api)).is_err(), "{agent}: from an API key");
            let custom = to_def(&form(agent, AuthKind::Custom, Some("https://gw.example.com")), None).unwrap();
            assert!(to_def(&no_url, Some(&custom)).is_err(), "{agent}: URL removed");
        }
        let by_hand = ProfileDef { agent: "claude".into(), keys: BTreeMap::from([("ANTHROPIC_AUTH_TOKEN".into(), "keychain".into())]), ..Default::default() };
        assert!(to_def(&form("codex", AuthKind::Custom, None), Some(&by_hand)).is_err(), "another agent");
    }

    /// Both keys and no base URL is the official API, as before, and neither key is lost
    #[test]
    fn both_keys_survive_a_form_save() {
        for (agent, api, custom) in [
            ("claude", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"),
            ("codex", "OPENAI_API_KEY", CODEX_PROVIDER_KEY),
            ("opencode", "OPENAI_API_KEY", OPENCODE_PROVIDER_KEY),
        ] {
            let keys = BTreeMap::from([(api.into(), "keychain:a".into()), (custom.into(), "keychain:b".into())]);
            let old = ProfileDef { agent: agent.into(), keys, ..Default::default() };
            let mut form = describe("p", &old);
            assert_eq!(form.auth, AuthKind::Api, "{agent}");
            assert_eq!(to_def(&form, Some(&old)).unwrap().keys, old.keys, "{agent}");
            // Switched to the CLI's own sign-in: no key is left
            form.auth = AuthKind::Login;
            assert!(to_def(&form, Some(&old)).unwrap().keys.is_empty(), "{agent}");
        }
    }

    #[test]
    fn a_model_written_by_hand_survives_a_form_save_without_a_base_url() {
        for (agent, key, var) in [("codex", CODEX_PROVIDER_KEY, "CODEX_CONFIG"), ("opencode", OPENCODE_PROVIDER_KEY, "OPENCODE_CONFIG_CONTENT")] {
            let old = ProfileDef {
                agent: agent.into(),
                keys: BTreeMap::from([(key.into(), "keychain".into())]),
                env: BTreeMap::from([(var.into(), r#"{"other":1,"model":"m1"}"#.into())]),
                ..Default::default()
            };
            let mut form = describe("p", &old);
            form.label = Some("Renamed".into());
            let saved = to_def(&form, Some(&old)).unwrap();
            assert_eq!(saved.env, old.env, "{agent}");
            assert!(!saved.isolate, "{agent}");
        }
        // The config file someone wrote stays as well
        let old = ProfileDef {
            agent: "codex".into(),
            isolate: true,
            keys: BTreeMap::from([(CODEX_PROVIDER_KEY.into(), "keychain".into())]),
            files: BTreeMap::from([("config.toml".into(), "model = \"m1\"\nmodel_reasoning_effort = \"high\"\n".into())]),
            ..Default::default()
        };
        let saved = to_def(&describe("p", &old), Some(&old)).unwrap();
        assert_eq!(saved.files, old.files);
        assert_eq!(describe("p", &saved).model.as_deref(), Some("m1"));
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
    fn another_model_leaves_the_rest_of_a_profile_alone() {
        for (agent, url) in [("claude", "https://gw.test/api"), ("codex", "https://gw.test/v1"), ("opencode", "https://gw.test/v1")] {
            let form = ProfileForm {
                name: "p".into(),
                agent: agent.into(),
                label: Some("P".into()),
                auth: AuthKind::Custom,
                base_url: Some(url.into()),
                isolate: true,
                config_dir: None,
                command: None,
                mcp: Vec::new(),
                fallback: None,
                provider: None,
                model: Some("old".into()),
            };
            let old = to_def(&form, None).unwrap();
            let new = with_model("p", &old, "org/new:free").unwrap().unwrap();
            let read = describe("p", &new);
            assert_eq!(read.model.as_deref(), Some("org/new:free"), "{agent}");
            assert_eq!(read.base_url.as_deref(), Some(url), "{agent}");
            assert_eq!((new.keys, new.isolate, new.label), (old.keys.clone(), old.isolate, old.label.clone()), "{agent}");
            assert!(with_model("p", &old, "two words").is_err(), "{agent}");
        }
        let by_hand =
            ProfileDef { agent: "claude".into(), env: [("ANTHROPIC_BASE_URL".to_string(), "http://localhost".to_string())].into(), ..Default::default() };
        assert!(with_model("p", &by_hand, "m").unwrap().is_none());
    }
}
