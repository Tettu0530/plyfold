//! MCP servers: their definitions, the keychain accounts of their secrets, and what an agent is given at launch

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use plyfold_acp::schema::{EnvVariable, HttpHeader, McpServer, McpServerHttp, McpServerSse, McpServerStdio};
use serde::{Deserialize, Serialize};

use crate::SecretStore;

/// Static authentication configuration for an HTTP or SSE MCP server.
/// Secret values always live in the OS keychain; config.toml stores only the kind and header names.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpAuthDef {
    #[default]
    None,
    /// `Authorization: Bearer <secret>` (token lives in Keychain)
    Bearer,
    /// Arbitrary HTTP headers whose values live in Keychain
    Headers {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        header_names: Vec<String>,
    },
}

impl McpAuthDef {
    pub fn is_none(&self) -> bool {
        matches!(self, Self::None)
    }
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
        /// Non-secret environment variables stored in config.toml
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        env: BTreeMap<String, String>,
        /// Secret environment variable names whose values live in the OS keychain
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        env_keys: Vec<String>,
    },
    Http {
        name: String,
        url: String,
        #[serde(default, skip_serializing_if = "McpAuthDef::is_none")]
        auth: McpAuthDef,
    },
    Sse {
        name: String,
        url: String,
        #[serde(default, skip_serializing_if = "McpAuthDef::is_none")]
        auth: McpAuthDef,
    },
}

/// Scope of an MCP server definition, used to namespace its OS keychain entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "profile", rename_all = "snake_case")]
pub enum McpScope {
    Shared,
    Profile(String),
}

impl McpScope {
    fn prefix(&self) -> String {
        match self {
            Self::Shared => "mcp/shared".into(),
            Self::Profile(profile) => format!("mcp/profile/{profile}"),
        }
    }
}

pub fn mcp_bearer_account(scope: &McpScope, server: &str) -> String {
    format!("{}/{}/bearer", scope.prefix(), server.trim())
}

pub fn mcp_header_account(scope: &McpScope, server: &str, header: &str) -> String {
    format!("{}/{}/header/{}", scope.prefix(), server.trim(), header.trim())
}

pub fn mcp_env_account(scope: &McpScope, server: &str, var: &str) -> String {
    format!("{}/{}/env/{}", scope.prefix(), server.trim(), var.trim())
}

/// An MCP server definition together with any credentials resolved from the OS keychain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedMcp {
    pub def: McpServerDef,
    pub headers: Vec<(String, String)>,
    pub env: Vec<(String, String)>,
    /// Secret entries that were expected in the keychain but missing
    pub missing_secrets: Vec<String>,
    /// Non-empty when a stored secret failed validation (e.g. control characters)
    pub invalid_secret: Option<String>,
}

impl ResolvedMcp {
    pub fn name(&self) -> &str {
        self.def.name()
    }

    /// Build a ResolvedMcp for an unauthenticated server (or tests that do not need keychain lookups)
    pub fn unauthenticated(def: McpServerDef) -> Self {
        let env = match &def {
            McpServerDef::Stdio { env, .. } => env.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            _ => Vec::new(),
        };
        Self { def, headers: Vec::new(), env, missing_secrets: Vec::new(), invalid_secret: None }
    }
}

fn push_redaction_secret(secrets: &mut Vec<String>, raw: &str) {
    if raw.is_empty() {
        return;
    }
    secrets.push(raw.to_string());
    if let Ok(json_str) = serde_json::to_string(raw) {
        let escaped = json_str.trim_matches('"');
        if escaped != raw && !escaped.is_empty() {
            secrets.push(escaped.to_string());
        }
    }
}

/// Resolve keychain-backed credentials for one MCP server and register their values for log redaction.
pub fn resolve_mcp_server(def: &McpServerDef, scope: &McpScope, secrets: &dyn SecretStore, secret_values: &mut Vec<String>) -> ResolvedMcp {
    let mut headers = Vec::new();
    let mut env = Vec::new();
    let mut missing_secrets = Vec::new();
    let mut invalid_secret = None;
    let name = def.name().trim();

    match def {
        McpServerDef::Stdio { env: plain_env, env_keys, .. } => {
            let mut by_key: BTreeMap<String, String> = BTreeMap::new();
            for (k, v) in plain_env {
                if !valid_mcp_env_name(k) || forbidden_mcp_env_name(k) || v.contains('\0') {
                    invalid_secret.get_or_insert_with(|| invalid_env_notice(name, k));
                    continue;
                }
                by_key.insert(k.clone(), v.clone());
            }
            for var in env_keys {
                if !valid_mcp_env_name(var) || forbidden_mcp_env_name(var) {
                    invalid_secret.get_or_insert_with(|| invalid_env_notice(name, var));
                    continue;
                }
                match secrets.get(&mcp_env_account(scope, name, var)) {
                    Ok(val) => {
                        if val.contains('\0') {
                            invalid_secret.get_or_insert_with(|| invalid_env_notice(name, var));
                            continue;
                        }
                        push_redaction_secret(secret_values, &val);
                        by_key.insert(var.clone(), val);
                    }
                    Err(_) => missing_secrets.push(var.clone()),
                }
            }
            env.extend(by_key);
        }
        McpServerDef::Http { auth, .. } | McpServerDef::Sse { auth, .. } => match auth {
            McpAuthDef::None => {}
            McpAuthDef::Bearer => match secrets.get(&mcp_bearer_account(scope, name)) {
                Ok(val) => {
                    let token = normalize_bearer_token(&val);
                    if token.is_empty() || !valid_http_header_value(token) {
                        invalid_secret = Some(invalid_header_notice(name, "Authorization"));
                    } else {
                        let header_val = format!("Bearer {token}");
                        push_redaction_secret(secret_values, token);
                        push_redaction_secret(secret_values, &header_val);
                        headers.push(("Authorization".into(), header_val));
                    }
                }
                Err(_) => missing_secrets.push("Bearer".into()),
            },
            McpAuthDef::Headers { header_names } => {
                for header in header_names {
                    if !valid_http_header_name(header) || forbidden_http_header_name(header) {
                        invalid_secret.get_or_insert_with(|| invalid_header_notice(name, header));
                        continue;
                    }
                    match secrets.get(&mcp_header_account(scope, name, header)) {
                        Ok(val) => {
                            if !valid_http_header_value(&val) {
                                invalid_secret.get_or_insert_with(|| invalid_header_notice(name, header));
                                continue;
                            }
                            push_redaction_secret(secret_values, &val);
                            headers.push((header.clone(), val));
                        }
                        Err(_) => missing_secrets.push(header.clone()),
                    }
                }
            }
        },
    }

    ResolvedMcp { def: def.clone(), headers, env, missing_secrets, invalid_secret }
}

fn invalid_header_notice(name: &str, header: &str) -> String {
    plyfold_i18n::tr!(
        "MCP サーバー「{name}」を無効にしました。ヘッダー「{header}」の設定または値が不正です",
        "MCP server “{name}” was not passed. Header “{header}” has an invalid name or value",
        "未传递 MCP 服务器“{name}”。请求头“{header}”的名称或值无效",
        "No se pasó el servidor MCP “{name}”. El encabezado “{header}” tiene un nombre o valor no válido",
        "O servidor MCP “{name}” não foi passado. O cabeçalho “{header}” tem um nome ou valor inválido",
        "Le serveur MCP « {name} » n'a pas été transmis. L'en-tête « {header} » a un nom ou une valeur invalide",
        "MCP 서버 ‘{name}’은(는) 전달하지 않습니다. 헤더 ‘{header}’의 이름 또는 값이 올바르지 않습니다",
        "MCP-сервер «{name}» не передан. Недопустимое имя или значение заголовка «{header}»"
    )
}

fn invalid_env_notice(name: &str, var: &str) -> String {
    plyfold_i18n::tr!(
        "MCP サーバー「{name}」を無効にしました。環境変数「{var}」の名前または値が不正です",
        "MCP server “{name}” was not passed. Environment variable “{var}” has an invalid name or value",
        "未传递 MCP 服务器“{name}”。环境变量“{var}”的名称或值无效",
        "No se pasó el servidor MCP “{name}”. La variable de entorno “{var}” tiene un nombre o valor no válido",
        "O servidor MCP “{name}” não foi passado. A variável de ambiente “{var}” tem um nome ou valor inválido",
        "Le serveur MCP « {name} » n'a pas été transmis. La variable d'environnement « {var} » a un nom ou une valeur invalide",
        "MCP 서버 ‘{name}’은(는) 전달하지 않습니다. 환경 변수 ‘{var}’의 이름 또는 값이 올바르지 않습니다",
        "MCP-сервер «{name}» не передан. Недопустимое имя или значение переменной окружения «{var}»"
    )
}

/// Servers to send, and one notice per server that was left out.
/// stdio is always allowed. HTTP and SSE are sent only when the agent advertised them.
/// A relative command with no path separator is looked up on PATH, because the protocol asks for an absolute path.
/// A server that cannot be sent (including missing keychain credentials) is skipped; the session still starts.
pub fn prepare_mcp(servers: &[ResolvedMcp], http: bool, sse: bool) -> (Vec<McpServer>, Vec<String>) {
    let mut out = Vec::new();
    let mut skipped = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for resolved in servers {
        let server = &resolved.def;
        let name = server.name().trim();
        if name.is_empty() {
            skipped.push(plyfold_i18n::tr!(
                "名前が未設定の MCP サーバーを無効にしました",
                "An MCP server with no name was not passed",
                "未传递没有名称的 MCP 服务器",
                "No se pasó un servidor MCP sin nombre",
                "Um servidor MCP sem nome não foi passado",
                "Un serveur MCP sans nom n'a pas été transmis",
                "이름이 없는 MCP 서버는 전달되지 않았습니다",
                "Не был передан сервер MCP без имени"
            ));
            continue;
        }
        if seen.contains(name) {
            skipped.push(plyfold_i18n::tr!(
                "MCP サーバー「{name}」を無効にしました。同じ名前のサーバーがすでに存在します",
                "MCP server “{name}” was not passed. That name is already used",
                "未传递 MCP 服务器“{name}”。已有同名服务器",
                "No se pasó el servidor MCP “{name}”. Ese nombre ya está en uso",
                "O servidor MCP “{name}” não foi passado. Esse nome já está em uso",
                "Le serveur MCP « {name} » n'a pas été transmis. Ce nom est déjà utilisé",
                "MCP 서버 “{name}”은 전달되지 않았습니다. 그 이름은 이미 사용 중입니다.",
                "Сервер MCP “{name}” не был указан. Это имя уже используется."
            ));
            continue;
        }
        if let Some(reason) = &resolved.invalid_secret {
            skipped.push(reason.clone());
            continue;
        }
        if !resolved.missing_secrets.is_empty() {
            let keys = resolved.missing_secrets.join(", ");
            skipped.push(plyfold_i18n::tr!(
                "MCP サーバー「{name}」を無効にしました。認証情報（{keys}）が OS の資格情報ストアに登録されていません",
                "MCP server “{name}” was not passed. Credentials ({keys}) are not saved in the OS credential store",
                "未传递 MCP 服务器“{name}”。凭据（{keys}）未保存在系统凭据存储中",
                "No se pasó el servidor MCP “{name}”. Las credenciales ({keys}) no están guardadas en el almacén de credenciales del sistema",
                "O servidor MCP “{name}” não foi passado. As credenciais ({keys}) não estão salvas no armazenamento de credenciais do sistema",
                "Le serveur MCP « {name} » n'a pas été transmis. Les identifiants ({keys}) ne sont pas enregistrés dans le gestionnaire d'identifiants du système",
                "MCP 서버 ‘{name}’은(는) 전달하지 않습니다. 인증 정보({keys})가 OS 자격 증명 저장소에 저장되어 있지 않습니다",
                "MCP-сервер «{name}» не передан. Учётные данные ({keys}) не сохранены в хранилище учётных данных ОС"
            ));
            continue;
        }
        let built = match server {
            McpServerDef::Stdio { command, args, .. } => match resolve_stdio(name, command) {
                Ok(path) => {
                    let env: Vec<EnvVariable> = resolved.env.iter().map(|(k, v)| EnvVariable::new(k, v)).collect();
                    Ok(McpServer::Stdio(McpServerStdio::new(name, path).args(args.clone()).env(env)))
                }
                Err(reason) => Err(reason),
            },
            McpServerDef::Http { url, .. } => remote(name, url, http, "HTTP").map(|()| {
                let headers: Vec<HttpHeader> = resolved.headers.iter().map(|(k, v)| HttpHeader::new(k, v)).collect();
                McpServer::Http(McpServerHttp::new(name, url.trim()).headers(headers))
            }),
            McpServerDef::Sse { url, .. } => remote(name, url, sse, "SSE").map(|()| {
                let headers: Vec<HttpHeader> = resolved.headers.iter().map(|(k, v)| HttpHeader::new(k, v)).collect();
                McpServer::Sse(McpServerSse::new(name, url.trim()).headers(headers))
            }),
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

    /// All OS keychain account names owned by this MCP server definition under `scope`.
    pub fn secret_accounts(&self, scope: &McpScope) -> Vec<String> {
        let name = self.name().trim();
        if name.is_empty() {
            return Vec::new();
        }
        match self {
            Self::Stdio { env_keys, .. } => env_keys.iter().map(|var| mcp_env_account(scope, name, var)).collect(),
            Self::Http { auth, .. } | Self::Sse { auth, .. } => match auth {
                McpAuthDef::None => Vec::new(),
                McpAuthDef::Bearer => vec![mcp_bearer_account(scope, name)],
                McpAuthDef::Headers { header_names } => header_names.iter().map(|h| mcp_header_account(scope, name, h)).collect(),
            },
        }
    }
}

/// Strip surrounding whitespace and an accidental leading `Bearer ` prefix from a bearer token.
pub fn normalize_bearer_token(value: &str) -> &str {
    let trimmed = value.trim();
    if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") { trimmed[7..].trim_start() } else { trimmed }
}

/// RFC 7230 HTTP header token validation (`tchar+`), bounded to 128 bytes.
pub fn valid_http_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~')
        })
}

/// Hop-by-hop and framing headers that must not be overridden on MCP HTTP/SSE requests.
pub fn forbidden_http_header_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "host" | "content-length" | "transfer-encoding" | "connection" | "upgrade" | "te" | "keep-alive" | "proxy-connection"
    )
}

/// Reject CR, LF and NUL to prevent HTTP header injection.
pub fn valid_http_header_value(value: &str) -> bool {
    !value.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0'))
}

/// POSIX-style environment variable name (`[A-Za-z_][A-Za-z0-9_]*`), bounded to 128 bytes.
pub fn valid_mcp_env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else { return false };
    name.len() <= 128 && (first.is_ascii_alphabetic() || first == b'_') && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Process-injection / loader environment variables that must not be set on stdio MCP servers.
pub fn forbidden_mcp_env_name(name: &str) -> bool {
    matches!(
        name.to_ascii_uppercase().as_str(),
        "PATH"
            | "LD_PRELOAD"
            | "LD_LIBRARY_PATH"
            | "DYLD_INSERT_LIBRARIES"
            | "DYLD_LIBRARY_PATH"
            | "DYLD_FRAMEWORK_PATH"
            | "IFS"
            | "BASH_ENV"
            | "ENV"
            | "NODE_OPTIONS"
            | "PYTHONPATH"
    )
}

fn resolve_stdio(name: &str, command: &str) -> Result<PathBuf, String> {
    let command = command.trim();
    if command.is_empty() {
        return Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」を無効にしました。コマンドが指定されていません",
            "MCP server “{name}” was not passed. The command is empty",
            "未传递 MCP 服务器“{name}”。命令为空",
            "No se pasó el servidor MCP “{name}”. El comando está vacío",
            "O servidor MCP “{name}” não foi passado. O comando está vazio",
            "Le serveur MCP « {name} » n'a pas été transmis. La commande est vide",
            "MCP 서버 “{name}”이 전달되지 않았습니다. 명령어는 비어 있습니다",
            "Сервер MCP “{name}” не был передан. Команда пустая"
        ));
    }
    let path = Path::new(command);
    if path.is_absolute() {
        if path.is_file() {
            return Ok(path.to_path_buf());
        }
        return Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」を無効にしました。コマンド {command} が見つかりません",
            "MCP server “{name}” was not passed. The command {command} was not found",
            "未传递 MCP 服务器“{name}”。找不到命令 {command}",
            "No se pasó el servidor MCP “{name}”. No se encontró el comando {command}",
            "O servidor MCP “{name}” não foi passado. O comando {command} não foi encontrado",
            "Le serveur MCP « {name} » n'a pas été transmis. La commande {command} est introuvable",
            "MCP 서버 “{name}”이 전달되지 않았습니다. 명령어 {command}을 찾을 수 없었습니다.",
            "Сервер MCP “{name}” не был указан. Команда {command} не была найдена."
        ));
    }
    if command.contains('/') || command.contains('\\') {
        return Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」を無効にしました。絶対パス、または PATH 内のコマンド名を指定してください",
            "MCP server “{name}” was not passed. Use an absolute path, or the name of a command on PATH",
            "未传递 MCP 服务器“{name}”。请使用绝对路径，或 PATH 中的命令名",
            "No se pasó el servidor MCP “{name}”. Usa una ruta absoluta o el nombre de un comando en PATH",
            "O servidor MCP “{name}” não foi passado. Use um caminho absoluto ou o nome de um comando no PATH",
            "Le serveur MCP « {name} » n'a pas été transmis. Utilisez un chemin absolu ou le nom d'une commande dans PATH",
            "MCP 서버 “{name}”는 전달되지 않았습니다. 절대적인 경로를 사용하거나 PATH에 있는 명령어의 이름을 사용해야 합니다.",
            "Сервер MCP “{name}” не был указан. Необходимо использовать абсолютный путь или имя команды, находящейся в PATH."
        ));
    }
    match which::which(command) {
        Ok(found) => Ok(found),
        Err(_) => Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」を無効にしました。コマンド {command} が見つかりません",
            "MCP server “{name}” was not passed. The command {command} was not found",
            "未传递 MCP 服务器“{name}”。找不到命令 {command}",
            "No se pasó el servidor MCP “{name}”. No se encontró el comando {command}",
            "O servidor MCP “{name}” não foi passado. O comando {command} não foi encontrado",
            "Le serveur MCP « {name} » n'a pas été transmis. La commande {command} est introuvable",
            "MCP 서버 “{name}”이 전달되지 않았습니다. 명령어 {command}을 찾을 수 없었습니다.",
            "Сервер MCP “{name}” не был указан. Команда {command} не была найдена."
        )),
    }
}

fn remote(name: &str, url: &str, advertised: bool, kind: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(plyfold_i18n::tr!(
            "名前が未設定の MCP サーバーを無効にしました",
            "An MCP server with no name was not passed",
            "未传递没有名称的 MCP 服务器",
            "No se pasó un servidor MCP sin nombre",
            "Um servidor MCP sem nome não foi passado",
            "Un serveur MCP sans nom n'a pas été transmis",
            "이름이 없는 MCP 서버는 전달되지 않았습니다",
            "Не был передан сервер MCP без имени"
        ));
    }
    if !advertised {
        return Err(plyfold_i18n::tr!(
            "MCP サーバー「{name}」を無効にしました。このエージェントは {kind} に対応していません",
            "MCP server “{name}” was not passed. This agent does not support {kind}",
            "未传递 MCP 服务器“{name}”。此智能体不支持 {kind}",
            "No se pasó el servidor MCP “{name}”. Este agente no admite {kind}",
            "O servidor MCP “{name}” não foi passado. Este agente não oferece suporte a {kind}",
            "Le serveur MCP « {name} » n'a pas été transmis. Cet agent ne prend pas en charge {kind}",
            "MCP 서버 “{name}”이 전달되지 않았습니다. 이 에이전트는 {kind}을 지원하지 않습니다.",
            "Сервер MCP “{name}” не был передан. Этот агент не поддерживает тип {kind}."
        ));
    }
    if mcp_url_ok(url) {
        return Ok(());
    }
    Err(plyfold_i18n::tr!(
        "MCP サーバー「{name}」を無効にしました。URL は https:// で始まる必要があります（http:// はローカルサーバーのみ）",
        "MCP server “{name}” was not passed. The URL must start with https:// (http:// only for a server on this machine)",
        "未传递 MCP 服务器“{name}”。URL 必须以 https:// 开头（http:// 仅限本机的服务器）",
        "No se pasó el servidor MCP “{name}”. La URL debe empezar con https:// (http:// solo para un servidor en esta máquina)",
        "O servidor MCP “{name}” não foi passado. A URL deve começar com https:// (http:// apenas para um servidor nesta máquina)",
        "Le serveur MCP « {name} » n'a pas été transmis. L'URL doit commencer par https:// (http:// uniquement pour un serveur sur cette machine)",
        "MCP 서버 “{name}”이 전달되지 않았습니다. URL은 반드시 https://로 시작해야 합니다 (이 머신상의 서버의 경우 http://로 시작하는 URL은 사용할 수 없습니다).",
        "Сервер MCP “{name}” не был указан. URL должен начинаться с https:// (http:// – только для серверов, находящихся на этой машине)."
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
