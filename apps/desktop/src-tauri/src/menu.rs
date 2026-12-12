//! Keep the default macOS menus and route tab shortcuts through the app from any webview.

use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID};
use tauri::{AppHandle, Emitter, Wry};

const CLOSE_TAB: &str = "close-tab";
const SELECT_TAB: &str = "select-tab-";

pub fn with_tab_shortcuts(app: &AppHandle<Wry>) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::default(app)?;
    // AppKit strips mnemonic markers from attached items. The template still has its original label.
    let close_window = PredefinedMenuItem::close_window(app, None)?.text()?.replace('&', "");
    for item in menu.items()? {
        let Some(submenu) = item.as_submenu() else { continue };
        for item in submenu.items()? {
            if let Some(predefined) = item.as_predefined_menuitem()
                && predefined.text()? == close_window
            {
                submenu.remove(predefined)?;
                // Tauri places Close Window in both File and Window.
                if submenu.id() == WINDOW_SUBMENU_ID {
                    continue;
                }
                submenu.append(&MenuItem::with_id(
                    app,
                    CLOSE_TAB,
                    plyfold_i18n::tr!(
                        "タブを閉じる",
                        "Close Tab",
                        "关闭标签页",
                        "Cerrar pestaña",
                        "Fechar aba",
                        "Fermer l'onglet",
                        "탭 닫기",
                        "Закрыть вкладку"
                    ),
                    true,
                    Some("Cmd+W"),
                )?)?;
                let select = Submenu::new(
                    app,
                    plyfold_i18n::tr!(
                        "タブに切り替え",
                        "Go to Tab",
                        "切换标签页",
                        "Ir a la pestaña",
                        "Ir para a aba",
                        "Aller à l'onglet",
                        "탭으로 이동",
                        "Перейти на вкладку"
                    ),
                    true,
                )?;
                for number in 1..=9 {
                    select.append(&MenuItem::with_id(app, format!("{SELECT_TAB}{number}"), number.to_string(), true, Some(format!("Cmd+{number}")))?)?;
                }
                submenu.append(&select)?;
            }
        }
    }
    Ok(menu)
}

pub fn handle_tab_shortcut(app: &AppHandle<Wry>, event: MenuEvent) {
    let id = event.id().as_ref();
    let index = if id == CLOSE_TAB {
        None
    } else if let Some(number) = id.strip_prefix(SELECT_TAB).and_then(|n| n.parse::<u8>().ok()) {
        Some(number)
    } else {
        return;
    };
    let _ = app.emit_to("main", "pane-tab-shortcut", index);
}
