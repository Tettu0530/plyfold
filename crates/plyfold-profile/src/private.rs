//! Folders and files only this person can get at, checked before they are used: what another account could have put there,
//! or can read, is refused rather than repaired

use std::fs::{DirBuilder, File, Metadata, OpenOptions};
use std::io;
use std::os::unix::fs::{DirBuilderExt as _, MetadataExt as _, OpenOptionsExt as _};
use std::path::Path;

pub fn own_uid() -> u32 {
    rustix::process::geteuid().as_raw()
}

/// Make the folder, for this person only from the start, or make sure that the one there is
pub fn private_dir(dir: &Path) -> io::Result<()> {
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match DirBuilder::new().mode(0o700).create(dir) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
        _ => {}
    }
    check_dir(dir)
}

pub fn check_dir(dir: &Path) -> io::Result<()> {
    let found = std::fs::symlink_metadata(dir)?;
    if !found.is_dir() {
        return Err(refused(dir));
    }
    check(dir, &found, own_uid(), "700")
}

/// Open a file for reading, if it is a plain one of this person's that nobody else can read
pub fn open_private(path: &Path) -> io::Result<File> {
    // NONBLOCK: a pipe in its place would otherwise be waited for
    let flags = rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK;
    let file = OpenOptions::new().read(true).custom_flags(flags.bits() as i32).open(path).map_err(|error| {
        // What NOFOLLOW says of a link
        if error.raw_os_error() == Some(rustix::io::Errno::LOOP.raw_os_error()) { refused(path) } else { error }
    })?;
    // Of what was opened, not of what may lie there by now
    let found = file.metadata()?;
    if !found.is_file() {
        return Err(refused(path));
    }
    check(path, &found, own_uid(), "600")?;
    Ok(file)
}

fn check(path: &Path, found: &Metadata, own: u32, wanted: &str) -> io::Result<()> {
    if found.uid() != own {
        return Err(refused(path));
    }
    if found.mode() & 0o077 != 0 {
        let path = path.display();
        return Err(io::Error::other(plyfold_i18n::tr!(
            "ほかのユーザーがアクセスできるため、使用できません: {path}。次のコマンドを実行してください: chmod {wanted} \"{path}\"",
            "Not used, because other users can access it: {path}. Run: chmod {wanted} \"{path}\"",
            "其他用户也能访问，因此不会使用：{path}。请运行：chmod {wanted} \"{path}\"",
            "No se usa porque otros usuarios pueden acceder: {path}. Ejecuta: chmod {wanted} \"{path}\"",
            "Não é usado porque outros usuários têm acesso: {path}. Execute: chmod {wanted} \"{path}\"",
            "Non utilisé, car d'autres utilisateurs y ont accès : {path}. Exécutez : chmod {wanted} \"{path}\"",
            "다른 사용자도 접근할 수 있어 사용하지 않습니다: {path}. 다음을 실행하세요: chmod {wanted} \"{path}\"",
            "Не используется, так как доступно другим пользователям: {path}. Выполните: chmod {wanted} \"{path}\""
        )));
    }
    Ok(())
}

fn refused(path: &Path) -> io::Error {
    let path = path.display();
    io::Error::other(plyfold_i18n::tr!(
        "シンボリックリンクであるか、所有者が異なるため、使用できません: {path}",
        "Not used, because it is a link or not your own: {path}",
        "这是链接或不属于你，因此不会使用：{path}",
        "No se usa porque es un enlace o no es tuyo: {path}",
        "Não é usado porque é um link ou não é seu: {path}",
        "Non utilisé, car c'est un lien ou il ne vous appartient pas : {path}",
        "링크이거나 본인의 것이 아니어서 사용하지 않습니다: {path}",
        "Не используется, так как это ссылка или принадлежит не вам: {path}"
    ))
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::{PermissionsExt as _, symlink};

    use super::*;

    #[test]
    fn a_folder_is_made_private_and_a_loose_or_linked_one_refused() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("a/keys");
        private_dir(&dir).unwrap();
        private_dir(&dir).unwrap();
        assert_eq!(std::fs::metadata(&dir).unwrap().mode() & 0o777, 0o700);

        symlink(&dir, root.path().join("link")).unwrap();
        assert!(private_dir(&root.path().join("link")).is_err());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o750)).unwrap();
        assert!(private_dir(&dir).unwrap_err().to_string().contains("chmod 700"));
        // Refused, not repaired
        assert_eq!(std::fs::metadata(&dir).unwrap().mode() & 0o777, 0o750);
    }

    #[test]
    fn what_belongs_to_someone_else_is_refused() {
        let root = tempfile::tempdir().unwrap();
        std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let found = std::fs::metadata(root.path()).unwrap();
        assert!(check(root.path(), &found, own_uid(), "700").is_ok());
        assert!(check(root.path(), &found, own_uid() + 1, "700").is_err());
    }
}
