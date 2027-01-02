//! Profiles and agents: listing, editing and deleting profiles, their keys and MCP servers, and agents from the
//! ACP Registry

use plyfold_core::SessionInfo;
use plyfold_profile::edit::{self, AuthKind, ProfileForm};
use plyfold_profile::{DailyLimit, McpScope};
use serde::Serialize;

use crate::{CmdResult, Host, err, registry};

#[derive(Serialize)]
pub(crate) struct ProfileSummary {
    name: String,
    agent: String,
    label: String,
    isolate: bool,
    /// Authenticates with a key (not an existing login)
    keyed: bool,
    /// Uses a key billed by use, so it can be another profile's fallback (not a sign-in or subscription token)
    uses_key: bool,
    /// Has a custom endpoint (base URL)
    custom_provider: bool,
    /// The agent's name, for agents added from the ACP Registry (built-in ones are named by the UI)
    agent_name: Option<String>,
    /// The agent's icon (SVG text), kept when it was added from the ACP Registry
    agent_icon: Option<String>,
    daily_limit: Option<DailyLimit>,
    /// The plugin provider behind its custom endpoint
    provider: Option<String>,
    /// Environment variable that gives a profile of this agent its own config directory
    config_dir_env: Option<String>,
}

pub(crate) fn list_profiles(state: &Host) -> CmdResult<Vec<ProfileSummary>> {
    let cfg = state.config.read().unwrap();
    let mut icon_cache: std::collections::HashMap<String, Option<String>> = std::collections::HashMap::with_capacity(cfg.agents.len());
    let mut meta = |agent: &str| {
        let name = cfg.agents.get(agent).and_then(|a| a.name.clone());
        let icon = if let Some(cached) = icon_cache.get(agent) {
            cached.clone()
        } else {
            let loaded = std::fs::read_to_string(registry::icon_path(&state.state_dir, agent)).ok();
            icon_cache.insert(agent.to_string(), loaded.clone());
            loaded
        };
        (name, icon)
    };
    let mut out: Vec<ProfileSummary> = cfg
        .profiles
        .iter()
        .map(|(name, p)| {
            let (agent_name, agent_icon) = meta(&p.agent);
            ProfileSummary {
                name: name.clone(),
                agent: p.agent.clone(),
                label: p.label.clone().unwrap_or_else(|| name.clone()),
                isolate: p.isolate,
                keyed: !p.keys.is_empty(),
                uses_key: p.uses_key(),
                custom_provider: edit::describe(name, p).auth == AuthKind::Custom
                    || p.env.keys().any(|k| k.ends_with("BASE_URL"))
                    || p.files.contains_key("config.toml"),
                agent_name,
                agent_icon,
                daily_limit: cfg.daily_limits.get(name).cloned(),
                provider: p.provider.clone(),
                config_dir_env: cfg.agents.get(&p.agent).and_then(|a| a.config_dir_env.clone()),
            }
        })
        .collect();
    // A bare agent name can also be chosen, as a default profile that uses the existing login
    for (agent, def) in &cfg.agents {
        let (agent_name, agent_icon) = meta(agent);
        out.push(ProfileSummary {
            name: agent.clone(),
            agent: agent.clone(),
            label: "default".into(),
            isolate: false,
            keyed: false,
            uses_key: false,
            custom_provider: false,
            agent_name,
            agent_icon,
            daily_limit: cfg.daily_limits.get(agent).cloned(),
            provider: None,
            config_dir_env: def.config_dir_env.clone(),
        });
    }
    Ok(out)
}

/// The agents in the ACP Registry, and which of them are built in or already added
pub(crate) async fn registry_agents(state: &Host) -> CmdResult<Vec<registry::Listed>> {
    let dir = state.state_dir.clone();
    let agents = state.config.read().unwrap().agents.clone();
    tokio::task::spawn_blocking(move || registry::list(&dir, &agents)).await.map_err(err)?
}

/// Add an agent from the ACP Registry (or update it to the registry's version)
pub(crate) async fn add_registry_agent(state: &Host, id: String) -> CmdResult<()> {
    let (dir, path) = (state.state_dir.clone(), state.config_path.clone());
    tokio::task::spawn_blocking(move || registry::add(&dir, &path, &id)).await.map_err(err)??;
    state.reload()
}

pub(crate) fn remove_registry_agent(state: &Host, id: String) -> CmdResult<()> {
    let (agents, used_by) = {
        let cfg = state.config.read().unwrap();
        let used_by: Vec<String> = cfg.profiles.iter().filter(|(_, p)| p.agent == id).map(|(n, _)| n.clone()).collect();
        (cfg.agents.clone(), used_by)
    };
    registry::remove(&state.state_dir, &state.config_path, &agents, &used_by, &id)?;
    state.reload()
}

/// Every agent Plyfold can start, how it starts, and the ACP Registry's version of it (read when the screen opens)
pub(crate) async fn agents(state: &Host) -> CmdResult<Vec<registry::AgentInfo>> {
    let (dir, path) = (state.state_dir.clone(), state.config_path.clone());
    let cfg = state.config.read().unwrap().clone();
    tokio::task::spawn_blocking(move || registry::agents(&dir, &path, &cfg)).await.map_err(err)?
}

/// Move an agent to the ACP Registry's version
pub(crate) async fn update_agent(state: &Host, id: String) -> CmdResult<()> {
    let (dir, path) = (state.state_dir.clone(), state.config_path.clone());
    tokio::task::spawn_blocking(move || registry::update(&dir, &path, &id)).await.map_err(err)??;
    state.reload()
}

/// Put a built-in agent's launch back to Plyfold's own
pub(crate) fn reset_agent(state: &Host, id: String) -> CmdResult<()> {
    registry::reset(&state.state_dir, &state.config_path, &id)?;
    state.reload()
}

/// Save how an agent starts (a new id adds an agent)
pub(crate) fn save_agent(state: &Host, id: String, launch: registry::Launch) -> CmdResult<()> {
    let agents = state.config.read().unwrap().agents.clone();
    registry::save(&state.config_path, &agents, &id, launch)?;
    state.reload()
}

/// How much of the subscription's 5-hour and weekly windows a profile has used
pub(crate) async fn profile_quota(state: &Host, profile: String) -> CmdResult<plyfold_core::quota::QuotaReport> {
    Ok(state.engine.profile_quota(&profile).await)
}

fn profile_not_found(name: &str) -> String {
    plyfold_i18n::tr!(
        "プロファイル '{name}' はありません",
        "Profile '{name}' not found",
        "配置文件 '{name}' 不存在",
        "No se encontró el perfil '{name}'",
        "Perfil '{name}' não encontrado",
        "Profil '{name}' introuvable",
        "프로필 ‘{name}’을 찾을 수 없습니다",
        "Профиль «{name}» не найден"
    )
}

#[derive(Serialize)]
pub(crate) struct ProfileDetail {
    form: ProfileForm,
    supported: Vec<AuthKind>,
    /// Environment variable that carries the key
    key_var: Option<String>,
    /// Keychain account name
    key_account: Option<String>,
    key_set: bool,
    /// Last 4 characters of the saved key (to tell keys apart; the full key never reaches the UI)
    key_tail: Option<String>,
    /// Other profiles that use the same key
    shared_with: Vec<String>,
    /// Environment variable overridden to give the profile its own config directory
    config_dir_env: Option<String>,
}

pub(crate) async fn profile_detail(state: &Host, name: String) -> CmdResult<ProfileDetail> {
    let (supported, mut form, mcp_defs, account, shared_with, config_dir_env) = {
        let cfg = state.config.read().unwrap();
        let def = cfg.profiles.get(&name).ok_or_else(|| profile_not_found(&name))?;
        let form = edit::describe(&name, def);
        let mcp_defs = def.mcp.clone();
        let account = edit::key_account(&name, def);
        let shared_with = match &account {
            Some((_, a)) => {
                cfg.profiles.iter().filter(|(n, d)| **n != name && edit::key_account(n, d).is_some_and(|(_, b)| &b == a)).map(|(n, _)| n.clone()).collect()
            }
            None => Vec::new(),
        };
        let supported = edit::supported_auth(&def.agent);
        let config_dir_env = cfg.agents.get(&def.agent).and_then(|a| a.config_dir_env.clone());
        (supported, form, mcp_defs, account, shared_with, config_dir_env)
    };
    let secrets = state.secrets.clone();
    let account_lookup = account.as_ref().map(|(_, a)| a.clone());
    let scope = McpScope::Profile(name);
    let (value, hydrated_mcp) = tokio::task::spawn_blocking(move || {
        let value = account_lookup.and_then(|a| secrets.get(&a).ok());
        let mcp = mcp_defs.iter().map(|s| edit::mcp_form_with_secrets(s, &scope, secrets.as_ref())).collect();
        (value, mcp)
    })
    .await
    .map_err(err)?;
    form.mcp = hydrated_mcp;
    Ok(ProfileDetail {
        supported,
        key_var: account.as_ref().map(|(v, _)| v.clone()),
        key_account: account.as_ref().map(|(_, a)| a.clone()),
        key_set: value.is_some(),
        key_tail: value.map(|v| v.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect()),
        shared_with,
        config_dir_env,
        form,
    })
}

/// Save. If the name differs from `original`, rename the profile (and move its keychain entry)
pub(crate) async fn save_profile(state: &Host, form: ProfileForm, original: Option<String>) -> CmdResult<()> {
    let (def, old_account, old_mcp) = {
        let cfg = state.config.read().unwrap();
        let renaming = original.as_deref().is_some_and(|o| o != form.name);
        if original.is_none() || renaming {
            edit::validate_name(&form.name, &cfg).map_err(err)?;
            if cfg.profiles.contains_key(&form.name) {
                return Err(plyfold_i18n::tr!(
                    "プロファイル '{}' はすでに存在します",
                    "A profile named '{}' already exists",
                    "名为 '{}' 的配置文件已存在",
                    "Ya existe un perfil llamado '{}'",
                    "Já existe um perfil chamado '{}'",
                    "Un profil nommé '{}' existe déjà",
                    "‘{0}’이라는 프로필이 이미 존재합니다",
                    "Профиль с названием '{0}' уже существует",
                    form.name
                ));
            }
        }
        if !cfg.agents.contains_key(&form.agent) {
            return Err(plyfold_i18n::tr!(
                "エージェント '{}' はありません",
                "Agent '{}' not found",
                "智能体 '{}' 不存在",
                "No se encontró el agente '{}'",
                "Agente '{}' não encontrado",
                "Agent '{}' introuvable",
                "에이전트 ‘{}’을 찾을 수 없습니다",
                "Агент «{}» не найден",
                form.agent
            ));
        }
        let existing = original.as_ref().and_then(|o| cfg.profiles.get(o));
        let def = edit::to_def(&form, existing).map_err(err)?;
        // A fallback is another profile of the same agent with a key billed by use; moving between subscriptions when
        // one hits its limit is the kind of use providers' terms forbid
        if let Some(to) = &def.fallback
            && !cfg.profiles.get(to).is_some_and(|p| p.agent == def.agent && p.uses_key())
        {
            return Err(plyfold_i18n::tr!(
                "切り替え先に指定できるのは、同じエージェントで API キーまたはカスタムプロバイダーを使用するプロファイルのみです（CLI のログインを使用するプロファイルは指定できません）",
                "The fallback must be a profile of the same agent that uses an API key or a custom provider (not one that uses the CLI's own sign-in)",
                "切换目标只能是同一智能体中使用 API 密钥或自定义提供商的配置文件（不能选择沿用 CLI 登录的配置）",
                "El perfil alternativo debe pertenecer al mismo agente y usar una clave API o un proveedor personalizado (no uno que use el inicio de sesión propio del CLI)",
                "O perfil alternativo deve ser do mesmo agente e usar uma chave API ou um provedor personalizado (não um que use o login próprio do CLI)",
                "Le profil de secours doit appartenir au même agent et utiliser une clé API ou un fournisseur personnalisé (et non la connexion propre au CLI)",
                "백그라운드는 API 키를 사용하거나 커스텀 프로바이더를 사용하는 동일한 에이전트의 프로필여야 합니다. (CLI 자체의 로그인 방식을 사용하는 것은 아닙니다.)",
                "В качестве альтернативы должно использоваться профиль того же агента, который работает с API-ключом или пользовательским провайдером (а не с встроенным в CLI способом входа)."
            ));
        }
        let old_account = original.as_ref().zip(existing).and_then(|(o, d)| edit::key_account(o, d));
        let old_mcp = existing.map(|d| d.mcp.clone()).unwrap_or_default();
        (def, old_account, old_mcp)
    };
    let secrets = state.secrets.clone();
    let config_path = state.config_path.clone();
    tokio::task::spawn_blocking(move || -> CmdResult<()> {
        let old_scope = McpScope::Profile(original.clone().unwrap_or_else(|| form.name.clone()));
        let new_scope = McpScope::Profile(form.name.clone());
        edit::sync_mcp_secrets(&old_scope, &new_scope, &old_mcp, &form.mcp, secrets.as_ref()).map_err(err)?;
        // On rename, move this profile's own key to the account under the new name
        if let (Some(orig), Some((_, old))) = (original.as_ref(), old_account.as_ref())
            && orig != &form.name
            && let Some((_, new)) = edit::key_account(&form.name, &def)
            && new != *old
            && let Ok(v) = secrets.get(old)
        {
            secrets.set(&new, &v).map_err(err)?;
            let _ = secrets.delete(old);
        }
        edit::save_profile(&config_path, &form.name, &def, original.as_deref()).map_err(err)
    })
    .await
    .map_err(err)??;
    state.reload()
}

/// The models a saved profile's custom endpoint offers
pub(crate) async fn profile_models(state: &Host, name: String) -> CmdResult<Vec<plyfold_core::plugins::ProviderModel>> {
    state.engine.profile_models(&name).await.map_err(err)
}

/// Change only the model of a profile, as saving its form would. Keys and MCP servers are not touched, so the keychain
/// is not asked
pub(crate) fn set_profile_model(state: &Host, name: String, model: String) -> CmdResult<()> {
    let def = {
        let cfg = state.config.read().unwrap();
        let existing = cfg.profiles.get(&name).ok_or_else(|| profile_not_found(&name))?;
        edit::with_model(&name, existing, &model).map_err(err)?.ok_or_else(|| {
            plyfold_i18n::tr!(
                "このプロファイルのモデルは、プロファイルの設定から変更してください",
                "Change this profile's model in the profile's settings",
                "请在配置文件的设置中更改此配置文件的模型",
                "Cambia el modelo de este perfil en los ajustes del perfil",
                "Altere o modelo deste perfil nas configurações do perfil",
                "Changez le modèle de ce profil dans les réglages du profil",
                "이 프로필의 모델은 프로필 설정에서 변경하세요",
                "Измените модель этого профиля в настройках профиля"
            )
        })?
    };
    edit::save_profile(&state.config_path, &name, &def, Some(&name)).map_err(err)?;
    state.reload()
}

pub(crate) fn save_daily_limit(state: &Host, name: String, limit: DailyLimit) -> CmdResult<()> {
    let cfg = state.config.read().unwrap();
    if !cfg.agents.contains_key(&name) && !cfg.profiles.contains_key(&name) {
        return Err(profile_not_found(&name));
    }
    drop(cfg);
    edit::set_daily_limit(&state.config_path, &name, &limit).map_err(err)?;
    state.reload()
}

/// MCP servers passed to every profile, as forms for the settings screen
pub(crate) async fn shared_mcp(state: &Host) -> CmdResult<Vec<edit::McpForm>> {
    let defs = state.config.read().unwrap().mcp.clone();
    let secrets = state.secrets.clone();
    tokio::task::spawn_blocking(move || defs.iter().map(|s| edit::mcp_form_with_secrets(s, &McpScope::Shared, secrets.as_ref())).collect()).await.map_err(err)
}

pub(crate) async fn save_shared_mcp(state: &Host, servers: Vec<edit::McpForm>) -> CmdResult<()> {
    let new_servers = edit::mcp_servers(&servers).map_err(err)?;
    let old_servers = state.config.read().unwrap().mcp.clone();
    let secrets = state.secrets.clone();
    let config_path = state.config_path.clone();
    tokio::task::spawn_blocking(move || -> CmdResult<()> {
        edit::sync_mcp_secrets(&McpScope::Shared, &McpScope::Shared, &old_servers, &servers, secrets.as_ref()).map_err(err)?;
        edit::set_shared_mcp(&config_path, &new_servers).map_err(err)
    })
    .await
    .map_err(err)??;
    state.reload()
}

/// Save a key to the keychain (the value is never logged or returned to the UI)
pub(crate) async fn set_profile_key(state: &Host, name: String, value: String) -> CmdResult<()> {
    let value = value.trim().to_string();
    if value.is_empty() {
        return Err(plyfold_i18n::tr!(
            "キーを入力してください",
            "The key is empty",
            "密钥为空",
            "La clave está vacía",
            "A chave está vazia",
            "La clé est vide",
            "키가 비어 있습니다",
            "Ключ пуст"
        ));
    }
    let account = {
        let cfg = state.config.read().unwrap();
        let def = cfg.profiles.get(&name).ok_or_else(|| profile_not_found(&name))?;
        let (_, account) = edit::key_account(&name, def).ok_or_else(|| {
            plyfold_i18n::tr!(
                "このプロファイルはキーを使用しません",
                "This profile does not use a key",
                "此配置文件不使用密钥",
                "Este perfil no usa una clave",
                "Este perfil não usa uma chave",
                "Ce profil n'utilise pas de clé",
                "이 프로필은 키를 사용하지 않습니다",
                "Этот профиль не использует ключ"
            )
        })?;
        account
    };
    let secrets = state.secrets.clone();
    tokio::task::spawn_blocking(move || secrets.set(&account, &value).map_err(err)).await.map_err(err)?
}

/// Delete. Also removes this profile's own key and MCP secrets from the keychain (shared keys are kept)
pub(crate) async fn delete_profile(state: &Host, name: String) -> CmdResult<()> {
    let (own, old_mcp) = {
        let cfg = state.config.read().unwrap();
        let def = cfg.profiles.get(&name).ok_or_else(|| profile_not_found(&name))?;
        (edit::key_account(&name, def).filter(|(var, a)| *a == format!("{name}/{var}")), def.mcp.clone())
    };
    let secrets = state.secrets.clone();
    let config_path = state.config_path.clone();
    tokio::task::spawn_blocking(move || -> CmdResult<()> {
        edit::remove_profile(&config_path, &name).map_err(err)?;
        if let Some((_, a)) = own {
            let _ = secrets.delete(&a);
        }
        edit::delete_mcp_secrets(&McpScope::Profile(name), &old_mcp, secrets.as_ref());
        Ok(())
    })
    .await
    .map_err(err)??;
    state.reload()
}

/// What a profile's agent offers now (models, efforts, modes, commands), without starting a session the user sees
pub(crate) async fn profile_options(state: &Host, name: String) -> CmdResult<SessionInfo> {
    state.engine.profile_options(&name).await.map_err(err)
}

pub(crate) async fn check_profile(state: &Host, name: String) -> CmdResult<plyfold_core::check::CheckResult> {
    Ok(state.engine.check_profile(&name).await)
}
