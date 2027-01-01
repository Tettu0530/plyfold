//! The skills `@` offers in the composer: folders with a SKILL.md, in the repository and in the home folder.
//! Naming one attaches its SKILL.md, so it works with every agent, also one that has no skills of its own

use std::io::Read as _;
use std::path::{Path, PathBuf};

use crate::{CmdResult, Host, blocking, expand_home};

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub(crate) struct Skill {
    /// As it is written after `@`; a plugin's is `plugin:skill`
    name: String,
    description: String,
    /// Its SKILL.md
    path: String,
}

/// Where the agents keep their skills, and which agent each folder belongs to
const FOLDERS: [(&str, &str); 5] =
    [("claude", ".claude/skills"), ("codex", ".codex/skills"), ("", ".agents/skills"), ("gemini", ".gemini/skills"), ("opencode", ".opencode/skills")];
/// The frontmatter is at the start; the rest of the file is the agent's to read
const HEAD: u64 = 16 * 1024;
const MAX_PER_FOLDER: usize = 500;
const MAX_DESCRIPTION: usize = 200;

/// The skills a message in `root` can name, those of its own `agent` before the others', the repository's before the person's
pub(crate) async fn list_skills(state: &Host, root: String, agent: Option<String>) -> CmdResult<Vec<Skill>> {
    blocking(state, move |e| {
        let root = PathBuf::from(expand_home(&root));
        // A repository not trusted yet has no say in what is offered
        let repo = (root.is_dir() && e.check_repo(&root).is_ok()).then_some(root);
        Ok(skills_in(repo.as_deref(), std::env::home_dir().as_deref(), agent.as_deref().unwrap_or_default()))
    })
    .await
}

fn skills_in(repo: Option<&Path>, home: Option<&Path>, agent: &str) -> Vec<Skill> {
    let own = |of: &str| !of.is_empty() && agent.contains(of);
    let mut found: Vec<Skill> = Vec::new();
    let mut add = |skills: Vec<Skill>| {
        for skill in skills {
            if !found.iter().any(|s| s.name == skill.name) {
                found.push(skill);
            }
        }
    };
    for mine in [true, false] {
        for base in [repo, home].into_iter().flatten() {
            for (_, folder) in FOLDERS.iter().filter(|(of, _)| own(of) == mine) {
                add(skills_of(&base.join(folder), None));
            }
        }
        if let Some(home) = home.filter(|_| own("claude") && mine) {
            for (plugin, folder) in claude_plugins(home, repo) {
                add(skills_of(&folder.join("skills"), Some(&plugin)));
            }
        }
    }
    found
}

fn skills_of(folder: &Path, plugin: Option<&str>) -> Vec<Skill> {
    let Ok(entries) = std::fs::read_dir(folder) else { return Vec::new() };
    let mut skills: Vec<Skill> = entries
        .flatten()
        .take(MAX_PER_FOLDER)
        .filter_map(|entry| {
            let path = entry.path().join("SKILL.md");
            // Opened only as a regular file: a pipe would never end
            if !std::fs::metadata(&path).ok()?.is_file() {
                return None;
            }
            let mut head = Vec::new();
            std::fs::File::open(&path).ok()?.take(HEAD).read_to_end(&mut head).ok()?;
            let meta = frontmatter(&String::from_utf8_lossy(&head));
            // One the agent uses by itself, which its author keeps out of the person's lists
            if meta.hidden {
                return None;
            }
            let own = meta.name.filter(|n| is_name(n)).or_else(|| entry.file_name().into_string().ok().filter(|n| is_name(n)))?;
            let name = plugin.map_or(own.clone(), |p| format!("{p}:{own}"));
            let mut description: String = meta.description.chars().take(MAX_DESCRIPTION).collect();
            if description.len() < meta.description.len() {
                description.push('…');
            }
            Some(Skill { name, description, path: path.to_string_lossy().into_owned() })
        })
        .collect();
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills
}

/// What can be written after `@` as one word
fn is_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 100 && !name.starts_with('.') && name.chars().all(|c| c.is_alphanumeric() || "-_.:".contains(c))
}

#[derive(Default)]
struct Meta {
    name: Option<String>,
    description: String,
    hidden: bool,
}

/// The few fields used here, from the simple YAML these files have: `key: value`, quoted or not, or a text on the
/// indented lines that follow
fn frontmatter(text: &str) -> Meta {
    let mut meta = Meta::default();
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return meta;
    }
    let mut fields: Vec<(String, String)> = Vec::new();
    for line in lines {
        if line.trim_end() == "---" {
            break;
        }
        if line.starts_with([' ', '\t']) {
            if let Some((_, value)) = fields.last_mut() {
                value.push(' ');
                value.push_str(line.trim());
            }
        } else if let Some((key, value)) = line.split_once(':') {
            let value = value.trim();
            let block = value.starts_with(['>', '|']) && value.len() <= 3;
            fields.push((key.trim().to_owned(), if block { String::new() } else { value.to_owned() }));
        }
    }
    for (key, value) in fields {
        let value = value.trim();
        let plain = ['"', '\''].iter().find_map(|q| value.strip_prefix(*q)?.strip_suffix(*q)).unwrap_or(value).replace("\\\"", "\"").replace("''", "'");
        match key.as_str() {
            "name" => meta.name = Some(plain),
            "description" => meta.description = plain.split_whitespace().collect::<Vec<_>>().join(" "),
            "user-invocable" => meta.hidden = plain == "false",
            _ => {}
        }
    }
    meta
}

/// Claude Code's installed plugins: their names and folders. One installed for a project counts only there
fn claude_plugins(home: &Path, repo: Option<&Path>) -> Vec<(String, PathBuf)> {
    let read = || -> Option<serde_json::Value> { serde_json::from_slice(&std::fs::read(home.join(".claude/plugins/installed_plugins.json")).ok()?).ok() };
    let Some(list) = read() else { return Vec::new() };
    let Some(plugins) = list["plugins"].as_object() else { return Vec::new() };
    let mut out = Vec::new();
    for (id, installs) in plugins {
        let name = id.split('@').next().unwrap_or(id);
        let here = installs.as_array().into_iter().flatten().find(|i| match i["projectPath"].as_str() {
            Some(project) => repo.is_some_and(|r| r.starts_with(project)),
            None => true,
        });
        if let Some(folder) = here.and_then(|i| i["installPath"].as_str()) {
            out.push((name.to_owned(), PathBuf::from(folder)));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: PathBuf, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn the_agents_own_skills_come_first_and_a_name_is_offered_once() {
        let dir = tempfile::tempdir().unwrap();
        let (repo, home) = (dir.path().join("repo"), dir.path().join("home"));
        write(repo.join(".claude/skills/review/SKILL.md"), "---\nname: review\ndescription: \"Of the \\\"repo\\\"\"\n---\nbody");
        write(home.join(".claude/skills/review/SKILL.md"), "---\nname: review\ndescription: mine\n---\n");
        write(home.join(".codex/skills/ship/SKILL.md"), "---\ndescription: >-\n  Two\n  lines\nname: ship\n---\n");
        write(home.join(".claude/skills/inner/SKILL.md"), "---\nname: inner\nuser-invocable: false\n---\n");
        write(home.join(".claude/skills/plain/SKILL.md"), "no frontmatter");
        std::fs::create_dir_all(home.join(".claude/skills/empty")).unwrap();

        let list = skills_in(Some(&repo), Some(&home), "claude");
        let names: Vec<_> = list.iter().map(|s| (s.name.as_str(), s.description.as_str())).collect();
        assert_eq!(names, [("review", "Of the \"repo\""), ("plain", ""), ("ship", "Two lines")]);
        assert_eq!(Path::new(&list[0].path), repo.join(".claude/skills/review/SKILL.md"));
        assert_eq!(skills_in(Some(&repo), Some(&home), "codex")[0].name, "ship");
        // Without the repository, the person's own
        assert_eq!(skills_in(None, Some(&home), "claude")[1].description, "mine");
    }

    #[test]
    fn a_plugins_skills_carry_its_name_and_a_projects_plugin_stays_there() {
        let dir = tempfile::tempdir().unwrap();
        let (repo, home) = (dir.path().join("repo"), dir.path().join("home"));
        for p in ["one", "two"] {
            write(dir.path().join(p).join("skills/go/SKILL.md"), "---\nname: go\n---\n");
        }
        let list = serde_json::json!({ "version": 2, "plugins": {
            "one@market": [{ "installPath": dir.path().join("one") }],
            "two@market": [{ "installPath": dir.path().join("two"), "projectPath": repo }],
        } });
        write(home.join(".claude/plugins/installed_plugins.json"), &list.to_string());
        let names = |repo: Option<&Path>, agent: &str| skills_in(repo, Some(&home), agent).into_iter().map(|s| s.name).collect::<Vec<_>>();
        assert_eq!(names(Some(&repo), "claude"), ["one:go", "two:go"]);
        assert_eq!(names(None, "claude"), ["one:go"]);
        assert!(names(Some(&repo), "codex").is_empty());
    }
}
