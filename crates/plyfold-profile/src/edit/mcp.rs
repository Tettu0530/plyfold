//! MCP servers in the form: checking them, writing the shared list, and keeping their secrets in the keychain

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::{read_doc, write_doc};
use crate::{
    McpAuthDef, McpScope, McpServerDef, ProfileError, SecretStore, forbidden_http_header_name, forbidden_mcp_env_name, mcp_bearer_account, mcp_env_account,
    mcp_header_account, normalize_bearer_token, valid_http_header_name, valid_http_header_value, valid_mcp_env_name,
};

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
            "MCP サーバーの名前は、空白を含めずに 40 文字以内で入力してください",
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
            "MCP サーバーの名前に使用できるのは、英数字と . - _ のみです",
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
                        "MCP サーバー「{name}」の環境変数「{var}」の値に NUL 文字は使用できません",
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
                    "MCP サーバー「{name}」の URL は https:// で始まる必要があります（http:// はローカルサーバーのみ）",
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
                                "MCP サーバー「{name}」の Bearer トークンに改行や制御文字は使用できません",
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
                                "MCP サーバー「{name}」のヘッダー「{hname}」の値に改行や制御文字は使用できません",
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
                                "MCP サーバー「{new_server}」の Bearer トークンに改行や制御文字は使用できません",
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
                                    "MCP サーバー「{new_server}」のヘッダー「{new_hname}」の値に改行や制御文字は使用できません",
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Config;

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
