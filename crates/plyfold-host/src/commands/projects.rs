//! Making a new project: a folder of its own that is a git repository from the start

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::github::home;
use crate::{CmdResult, Host, dirs, err};

/// Make the folder `name` in `parent` (which is made too when it is missing), with a git repository and an empty first
/// commit in it. Returns its full path
pub(crate) async fn create_project(_: &Host, name: String, parent: String) -> CmdResult<String> {
    let made = tokio::task::spawn_blocking(move || create(&name, &dirs::expand(parent.trim(), &home()))).await.map_err(err)??;
    Ok(made.to_string_lossy().into_owned())
}

/// Nothing that exists is touched: a folder of that name is an error, and only what was made here is removed when git
/// fails
fn create(name: &str, parent: &Path) -> CmdResult<PathBuf> {
    let name = name.trim();
    if !is_folder_name(name) {
        return Err(plyfold_i18n::tr!(
            "この名前はフォルダー名に使用できません。/ \\ : * ? \" < > | を含まない名前を指定してください",
            "This name can't be used for a folder. Choose one without / \\ : * ? \" < > |",
            "此名称不能用作文件夹名。请使用不含 / \\ : * ? \" < > | 的名称",
            "Este nombre no sirve para una carpeta. Elige uno sin / \\ : * ? \" < > |",
            "Este nome não pode ser usado em uma pasta. Escolha um sem / \\ : * ? \" < > |",
            "Ce nom ne convient pas à un dossier. Choisissez-en un sans / \\ : * ? \" < > |",
            "폴더 이름으로 사용할 수 없습니다. / \\ : * ? \" < > | 없이 입력하세요",
            "Это имя не подходит для папки. Выберите имя без / \\ : * ? \" < > |"
        ));
    }
    if !parent.is_absolute() {
        return Err(plyfold_i18n::tr!(
            "作成場所には、/ または ~ で始まるフォルダーのパスを指定してください",
            "Enter the location as a full folder path, or one that starts with ~",
            "请输入完整的文件夹路径，或以 ~ 开头的路径",
            "Introduce la ubicación como ruta completa, o una que empiece por ~",
            "Insira o local como caminho completo, ou um que comece com ~",
            "Saisissez un chemin de dossier complet, ou commençant par ~",
            "전체 폴더 경로 또는 ~로 시작하는 경로를 입력하세요",
            "Введите полный путь к папке или путь, начинающийся с ~"
        ));
    }
    std::fs::create_dir_all(parent).map_err(err)?;
    let dir = parent.join(name);
    match std::fs::create_dir(&dir) {
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {
            return Err(plyfold_i18n::tr!(
                "同じ名前のフォルダーまたはファイルがすでに存在します。別の名前を指定するか、フォルダーの一覧から選択してください",
                "A folder or file with this name already exists. Use another name, or choose it as the folder to work in",
                "已存在同名的文件夹或文件。请换一个名称，或将其选为工作文件夹",
                "Ya existe una carpeta o un archivo con este nombre. Usa otro nombre o elígela como carpeta de trabajo",
                "Já existe uma pasta ou um arquivo com este nome. Use outro nome ou escolha-a como pasta de trabalho",
                "Un dossier ou un fichier porte déjà ce nom. Changez de nom, ou choisissez-le comme dossier de travail",
                "같은 이름의 폴더나 파일이 이미 있습니다. 다른 이름을 쓰거나 작업할 폴더로 선택하세요",
                "Папка или файл с таким именем уже есть. Выберите другое имя или укажите её как папку для работы"
            ));
        }
        made => made.map_err(err)?,
    }
    if let Err(e) = plyfold_worktree::init_new(&dir) {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(err(e));
    }
    Ok(dir)
}

/// Whether this is one folder's name on every system, so a project can move between them
fn is_folder_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    let numbered = |s: &str| s.strip_prefix("COM").or(s.strip_prefix("LPT")).is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit());
    !name.is_empty()
        && !name.ends_with('.')
        && !name.eq_ignore_ascii_case(".git")
        && !name.contains(|c: char| c.is_control() || r#"/\:*?"<>|"#.contains(c))
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !numbered(&stem)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("plyfold-project-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_project_is_one_folder() {
        for ok in ["app", "my app", "日本語", ".config", "a.b", "console", "com10"] {
            assert!(is_folder_name(ok), "{ok}");
        }
        for bad in ["", ".", "..", "a/b", "a\\b", "../x", "c:x", "a.", ".git", "nul", "Con.txt", "com1", "a\nb"] {
            assert!(!is_folder_name(bad), "{bad}");
        }
    }

    #[test]
    fn a_new_project_is_a_repository_with_a_first_commit() {
        let parent = temp("new").join("deep");
        let dir = create(" app ", &parent).unwrap();
        assert_eq!(dir, parent.join("app"));
        assert!(plyfold_worktree::head(&dir).is_some());
        // One made inside it is a repository of its own
        let inner = create("inner", &dir).unwrap();
        assert!(inner.join(".git").is_dir());
        std::fs::remove_dir_all(parent.parent().unwrap()).unwrap();
    }

    #[test]
    fn what_is_there_already_is_left_alone() {
        let parent = temp("taken");
        std::fs::create_dir_all(parent.join("app")).unwrap();
        std::fs::write(parent.join("app/file"), "x").unwrap();
        assert!(create("app", &parent).is_err());
        assert!(!parent.join("app/.git").exists());
        assert_eq!(std::fs::read_to_string(parent.join("app/file")).unwrap(), "x");
        assert!(create("app", Path::new("relative")).is_err());
        std::fs::remove_dir_all(&parent).unwrap();
    }
}
