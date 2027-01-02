//! `plyfold keys` where there is no `security` command: the key goes to the running server's store, or to the one a
//! server would choose

use std::io::{IsTerminal as _, Write as _};
use std::path::Path;

use anyhow::{Result, bail};
use plyfold_host::control::{Ask, AskError, ask};
use plyfold_i18n::tr;
use plyfold_profile::SecretStore;
use plyfold_profile::key_file::server_store;
use rustix::termios::{LocalModes, OptionalActions, tcgetattr, tcsetattr};

use crate::server::{keys_line, own_folder};

pub fn set(state_dir: &Path, account: String) -> Result<()> {
    let value = read(&account)?;
    let value = value.trim();
    if value.is_empty() {
        bail!(tr!(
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
    let there = Ask::SetKey { account: account.clone(), value: value.into() };
    change(state_dir, &there, |store| store.set(&account, value))
}

pub fn delete(state_dir: &Path, account: String) -> Result<()> {
    let there = Ask::DeleteKey { account: account.clone() };
    change(state_dir, &there, |store| store.delete(&account))
}

fn change(state_dir: &Path, there: &Ask, here: impl FnOnce(&dyn SecretStore) -> Result<(), plyfold_profile::ProfileError>) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let file = match runtime.block_on(ask(state_dir, there)) {
        Ok(file) => file,
        Err(AskError::NotRunning) => {
            own_folder(state_dir)?;
            let store = server_store(state_dir, crate::KEYCHAIN_SERVICE)?;
            here(&*store.secrets)?;
            store.file
        }
        Err(error) => return Err(error.into()),
    };
    println!("{}", keys_line(file.as_deref()));
    Ok(())
}

/// Typed without showing it, or a line that is piped in. Never an argument, which other users could see
fn read(account: &str) -> Result<String> {
    let input = std::io::stdin();
    if !input.is_terminal() {
        let mut line = String::new();
        input.read_line(&mut line)?;
        return Ok(line);
    }
    eprint!(
        "{}",
        tr!(
            "{account} の値（画面には表示されません）: ",
            "Value for {account} (it is not shown): ",
            "{account} 的值（不会显示）：",
            "Valor de {account} (no se muestra): ",
            "Valor de {account} (não é exibido): ",
            "Valeur de {account} (elle ne s'affiche pas) : ",
            "{account} 값(화면에 표시되지 않음): ",
            "Значение {account} (не отображается): "
        )
    );
    std::io::stderr().flush()?;
    let before = tcgetattr(&input)?;
    let mut hidden = before.clone();
    // Ctrl-C too comes as a character, so the terminal is never left without its echo
    hidden.local_modes.remove(LocalModes::ECHO | LocalModes::ICANON | LocalModes::ISIG);
    tcsetattr(&input, OptionalActions::Flush, &hidden)?;
    let typed = typed(input.lock());
    tcsetattr(&input, OptionalActions::Now, &before)?;
    eprintln!();
    let Some(typed) = typed? else { std::process::exit(130) };
    Ok(String::from_utf8(typed)?)
}

/// None: Ctrl-C
fn typed(input: impl std::io::BufRead) -> std::io::Result<Option<Vec<u8>>> {
    let mut typed = Vec::new();
    for byte in input.bytes() {
        match byte? {
            b'\r' | b'\n' | 4 => break,
            3 => return Ok(None),
            8 | 127 => _ = typed.pop(),
            // Ctrl-U
            21 => typed.clear(),
            other => typed.push(other),
        }
    }
    Ok(Some(typed))
}

#[cfg(test)]
mod tests {
    use super::typed;

    #[test]
    fn a_typed_key_can_be_corrected_and_given_up() {
        assert_eq!(typed(&b"no\x15sk-aX\x7fb\rrest"[..]).unwrap().unwrap(), b"sk-ab");
        assert!(typed(&b"sk\x03"[..]).unwrap().is_none());
    }
}
