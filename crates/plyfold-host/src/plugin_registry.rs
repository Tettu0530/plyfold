//! The registry of official plugins: `registry.json` in the plyfold-plugins repository names each plugin's newest
//! package and its sha256. Plyfold lists them, and downloads one when the person asks to add or update it. A package is
//! taken only from that repository's releases and only when it matches the sha256; it then goes through the same checks
//! and the same dialog as a `.plyfold-plugin` file opened by hand. Nothing is updated by itself.
//!
//! Fetched with the system's curl, like the ACP Registry. The last list that arrived is kept in the state directory and
//! used when the network is not there.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use plyfold_core::plugins::{PACKAGE_EXT, SCHEMA, valid_name};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const INDEX_URL: &str = "https://raw.githubusercontent.com/Tettu0530/plyfold-plugins/main/registry.json";
const PACKAGE_PREFIX: &str = "https://github.com/Tettu0530/plyfold-plugins/releases/download/";
const SOURCE_PREFIX: &str = "https://github.com/Tettu0530/plyfold-plugins/tree/";
/// The layout of registry.json this version reads
const FORMAT: u64 = 1;
/// Bytes. The index is a short list; a package holds at most 4 MB of files
const MAX_INDEX: usize = 1024 * 1024;
const MAX_PACKAGE: usize = 8 * 1024 * 1024;
const MAX_THUMBNAIL: usize = 32 * 1024;

#[derive(Debug, Clone, Deserialize)]
struct Entry {
    id: String,
    name: String,
    version: String,
    #[serde(default)]
    description: String,
    /// The manifest schema the plugin needs
    schema: u32,
    /// The picture on its card: an SVG, shown as an image (so nothing in it runs or loads)
    thumbnail: Option<String>,
    package: Package,
}

#[derive(Debug, Clone, Deserialize)]
struct Package {
    url: String,
    sha256: String,
}

/// A plugin as the Plugins screen lists it
#[derive(Debug, Serialize)]
pub struct Listed {
    id: String,
    name: String,
    version: String,
    description: String,
    thumbnail: Option<String>,
    /// Where its files can be read
    source_url: String,
    /// It needs a newer Plyfold
    needs_newer: bool,
}

/// Digits and dots, then letters, digits, dots and dashes: a version is part of a URL
fn valid_version(v: &str) -> bool {
    v.len() <= 64 && v.starts_with(|c: char| c.is_ascii_digit()) && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
}

impl Entry {
    /// Its package is the one the release of this version published, with a checksum
    fn valid(&self) -> bool {
        valid_name(&self.id)
            && valid_version(&self.version)
            && !self.name.trim().is_empty()
            && self.package.url == format!("{PACKAGE_PREFIX}{0}-v{1}/{0}-{1}.{PACKAGE_EXT}", self.id, self.version)
            && self.package.sha256.len() == 64
            && self.package.sha256.chars().all(|c| c.is_ascii_hexdigit())
    }
}

/// The entries that can be used. One that cannot is left out without hiding the others
fn parse(bytes: &[u8]) -> Result<Vec<Entry>, String> {
    let index: Value = serde_json::from_slice(bytes).map_err(|e| format!("registry.json: {e}"))?;
    if index.get("format").and_then(Value::as_u64) != Some(FORMAT) {
        return Err(plyfold_i18n::tr!(
            "プラグインの一覧が新しい形式のため、読み取れません。Plyfold を更新してください",
            "The plugin list uses a newer format. Update Plyfold to read it",
            "插件列表使用了较新的格式。请更新 Plyfold",
            "La lista de complementos usa un formato más nuevo. Actualiza Plyfold para leerla",
            "A lista de plugins usa um formato mais novo. Atualize o Plyfold para lê-la",
            "La liste des plugins utilise un format plus récent. Mettez Plyfold à jour pour la lire",
            "플러그인 목록이 더 새로운 형식입니다. Plyfold를 업데이트하세요",
            "Список плагинов в более новом формате. Обновите Plyfold, чтобы прочитать его"
        ));
    }
    let entries = index.get("plugins").and_then(Value::as_array).cloned().unwrap_or_default();
    Ok(entries.into_iter().filter_map(|v| serde_json::from_value::<Entry>(v).ok()).filter(Entry::valid).collect())
}

fn curl(url: &str, max_bytes: usize, seconds: &str) -> Result<Vec<u8>, String> {
    let max = max_bytes.to_string();
    let out = crate::platform::command("curl")
        .args(["-fsSL", "--max-time", seconds, "--max-filesize", &max, "--proto", "=https", "--proto-redir", "=https", url])
        .output()
        .map_err(|e| format!("curl: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    if out.stdout.len() > max_bytes {
        return Err(format!("larger than {} MB", max_bytes / 1024 / 1024));
    }
    Ok(out.stdout)
}

fn fetch_index() -> Result<Vec<u8>, String> {
    // A development build can read a list from a file, to try one that is not published yet
    if cfg!(debug_assertions)
        && let Some(path) = std::env::var_os("PLYFOLD_PLUGIN_REGISTRY")
    {
        return std::fs::read(path).map_err(|e| e.to_string());
    }
    curl(INDEX_URL, MAX_INDEX, "20").map_err(|e| {
        plyfold_i18n::tr!(
            "プラグインの一覧を取得できません: {}",
            "Cannot fetch the plugin list: {}",
            "无法获取插件列表：{}",
            "No se puede obtener la lista de complementos: {}",
            "Não é possível obter a lista de plugins: {}",
            "Impossible de récupérer la liste des plugins : {}",
            "플러그인 목록을 가져올 수 없습니다: {}",
            "Не удалось получить список плагинов: {}",
            e
        )
    })
}

/// The registry, fresh when the network allows, else the copy from the last time
fn load(state_dir: &Path) -> Result<Vec<Entry>, String> {
    let cache = state_dir.join("plugin-registry.json");
    match fetch_index() {
        Ok(bytes) => {
            let entries = parse(&bytes)?;
            let _ = std::fs::write(&cache, &bytes);
            Ok(entries)
        }
        Err(e) => parse(&std::fs::read(&cache).map_err(|_| e)?),
    }
}

impl From<Entry> for Listed {
    fn from(e: Entry) -> Self {
        Listed {
            source_url: format!("{SOURCE_PREFIX}{0}-v{1}/plugins/{0}", e.id, e.version),
            needs_newer: e.schema > SCHEMA,
            thumbnail: e.thumbnail.filter(|svg| svg.starts_with("<svg") && svg.len() <= MAX_THUMBNAIL),
            id: e.id,
            name: e.name,
            version: e.version,
            description: e.description,
        }
    }
}

pub fn list(state_dir: &Path) -> Result<Vec<Listed>, String> {
    let mut out: Vec<Listed> = load(state_dir)?.into_iter().map(Listed::from).collect();
    out.sort_by_key(|e| e.name.to_lowercase());
    Ok(out)
}

fn matches(bytes: &[u8], sha256: &str) -> bool {
    use sha2::{Digest, Sha256};
    let got: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
    got.eq_ignore_ascii_case(sha256)
}

/// A downloaded package that matched its checksum. The file is deleted when this is dropped
pub struct Download {
    pub path: PathBuf,
    pub version: String,
}

impl Drop for Download {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Download a plugin's package and check it against the registry's sha256
pub fn download(state_dir: &Path, id: &str) -> Result<Download, String> {
    static N: AtomicU64 = AtomicU64::new(0);
    let entry = load(state_dir)?.into_iter().find(|e| e.id == id).ok_or_else(|| {
        plyfold_i18n::tr!(
            "このプラグインは一覧にありません: {}",
            "This plugin is not in the list: {}",
            "列表中没有此插件：{}",
            "Este complemento no está en la lista: {}",
            "Este plugin não está na lista: {}",
            "Ce plugin n'est pas dans la liste : {}",
            "목록에 없는 플러그인입니다: {}",
            "Этого плагина нет в списке: {}",
            id
        )
    })?;
    let bytes = curl(&entry.package.url, MAX_PACKAGE, "120").map_err(|e| {
        plyfold_i18n::tr!(
            "{} をダウンロードできません: {}",
            "Cannot download {}: {}",
            "无法下载 {}：{}",
            "No se puede descargar {}: {}",
            "Não é possível baixar {}: {}",
            "Impossible de télécharger {} : {}",
            "{}을(를) 다운로드할 수 없습니다: {}",
            "Не удалось скачать {}: {}",
            entry.name,
            e
        )
    })?;
    if !matches(&bytes, &entry.package.sha256) {
        return Err(plyfold_i18n::tr!(
            "{} のチェックサムが一覧の値と一致しないため、追加できません",
            "{} does not match the checksum in the list, so it is not added",
            "{} 与列表中的校验和不一致，因此不会添加",
            "{} no coincide con la suma de comprobación de la lista, así que no se añade",
            "{} não corresponde à soma de verificação da lista, por isso não é adicionado",
            "{} ne correspond pas à la somme de contrôle de la liste : il n'est pas ajouté",
            "{}이(가) 목록의 체크섬과 일치하지 않아 추가하지 않습니다",
            "{} не совпадает с контрольной суммой в списке, поэтому не добавлен",
            entry.name
        ));
    }
    let dir = state_dir.join("plugin-downloads");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{id}-{}-{}.{PACKAGE_EXT}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    let download = Download { path, version: entry.version };
    std::fs::write(&download.path, bytes).map_err(|e| e.to_string())?;
    Ok(download)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(id: &str, version: &str) -> Value {
        json!({ "id": id, "name": id, "version": version, "description": "d", "schema": 1, "package": {
            "url": format!("{PACKAGE_PREFIX}{id}-v{version}/{id}-{version}.plyfold-plugin"), "sha256": "a".repeat(64), "size": 1 } })
    }

    fn ids(plugins: Vec<Value>) -> Vec<String> {
        parse(json!({ "format": 1, "plugins": plugins }).to_string().as_bytes()).unwrap().into_iter().map(|e| e.id).collect()
    }

    #[test]
    fn leaves_out_entries_it_cannot_trust() {
        let with = |f: &dyn Fn(&mut Value)| {
            let mut e = entry("bad", "1.0.0");
            f(&mut e);
            e
        };
        let bad = vec![
            with(&|e| e["package"]["url"] = json!("https://example.com/bad-1.0.0.plyfold-plugin")),
            // Another plugin's release, and a path that climbs out of the releases
            with(&|e| e["package"]["url"] = json!(format!("{PACKAGE_PREFIX}other-v1.0.0/bad-1.0.0.plyfold-plugin"))),
            with(&|e| e["version"] = json!("1.0.0/../../../x")),
            with(&|e| e["id"] = json!("../bad")),
            with(&|e| e["package"]["sha256"] = json!("abc")),
            with(&|e| drop(e.as_object_mut().unwrap().remove("package"))),
        ];
        for e in bad {
            assert_eq!(ids(vec![e.clone(), entry("good", "0.1.0")]), ["good"], "{e}");
        }
    }

    #[test]
    fn a_wrong_thumbnail_only_loses_the_picture() {
        let shown = |thumbnail: Value| {
            let mut e = entry("a", "1.0.0");
            e["thumbnail"] = thumbnail;
            let e = parse(json!({ "format": 1, "plugins": [e] }).to_string().as_bytes()).unwrap().remove(0);
            Listed::from(e).thumbnail
        };
        assert_eq!(shown(json!("<svg/>")).as_deref(), Some("<svg/>"));
        assert_eq!(shown(json!("https://example.com/a.svg")), None);
        assert_eq!(shown(json!(format!("<svg>{}</svg>", " ".repeat(MAX_THUMBNAIL)))), None);
        assert_eq!(shown(Value::Null), None);
    }

    #[test]
    fn refuses_a_newer_format() {
        assert!(parse(json!({ "format": 2, "plugins": [entry("a", "1.0.0")] }).to_string().as_bytes()).is_err());
        assert!(parse(b"<html>").is_err());
    }

    /// Downloads every listed package from GitHub: `cargo test -p plyfold-desktop -- --ignored every_listed_package`
    #[test]
    #[ignore = "needs the network"]
    fn every_listed_package_downloads_and_matches() {
        let state = std::env::temp_dir().join(format!("plyfold-plugin-registry-{}", std::process::id()));
        std::fs::create_dir_all(&state).unwrap();
        let listed = list(&state).unwrap();
        assert!(!listed.is_empty());
        for p in listed {
            let package = download(&state, &p.id).unwrap();
            let (_, info) = plyfold_core::plugins::stage_package(&state, &package.path, "check").unwrap();
            assert_eq!((info.id, info.version), (p.id, Some(p.version)));
        }
        assert_eq!(std::fs::read_dir(state.join("plugin-downloads")).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&state);
    }

    #[test]
    fn checks_the_sum() {
        let empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert!(matches(b"", empty) && matches(b"", &empty.to_uppercase()));
        assert!(!matches(b"x", empty));
    }
}
