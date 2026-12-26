//! Keep the default macOS menus and route tab shortcuts through the app from any webview.

use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID};
use tauri::{AppHandle, Emitter, Manager, Wry};

const CLOSE_TAB: &str = "close-tab";
const GO_TO_TAB: &str = "go-to-tab";
const SELECT_TAB: &str = "select-tab-";
const GO_TO_VIEW: &str = "go-to-view";
const SELECT_VIEW: &str = "select-view-";

fn close_tab_title() -> String {
    plyfold_i18n::tr!("タブを閉じる", "Close Tab", "关闭标签页", "Cerrar pestaña", "Fechar aba", "Fermer l'onglet", "탭 닫기", "Закрыть вкладку")
}

fn go_to_tab_title() -> String {
    plyfold_i18n::tr!("タブに切り替え", "Go to Tab", "切换标签页", "Ir a la pestaña", "Ir para a aba", "Aller à l'onglet", "탭으로 이동", "Перейти на вкладку")
}

fn go_to_view_title() -> String {
    plyfold_i18n::tr!(
        "画面に切り替え",
        "Go to View",
        "切换到视图",
        "Ir a la vista",
        "Ir para a visualização",
        "Aller à la vue",
        "화면으로 이동",
        "Перейти к экрану"
    )
}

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
                submenu.append(&MenuItem::with_id(app, CLOSE_TAB, close_tab_title(), true, Some("Cmd+W"))?)?;
                let select = Submenu::with_id(app, GO_TO_TAB, go_to_tab_title(), true)?;
                for number in 1..=9 {
                    select.append(&MenuItem::with_id(app, format!("{SELECT_TAB}{number}"), number.to_string(), true, Some(format!("Cmd+{number}")))?)?;
                }
                submenu.append(&select)?;
                let view = Submenu::with_id(app, GO_TO_VIEW, go_to_view_title(), true)?;
                for number in 1..=9 {
                    view.append(&MenuItem::with_id(app, format!("{SELECT_VIEW}{number}"), number.to_string(), true, Some(format!("Cmd+Ctrl+{number}")))?)?;
                }
                submenu.append(&view)?;
            }
        }
    }
    Ok(menu)
}

/// Put the tab items' titles in the current language (the menu is built once, at startup)
pub fn refresh_titles(app: &AppHandle<Wry>) -> tauri::Result<()> {
    let Some(menu) = app.menu() else { return Ok(()) };
    for item in menu.items()? {
        let Some(submenu) = item.as_submenu() else { continue };
        for item in submenu.items()? {
            match item.id().as_ref() {
                CLOSE_TAB => {
                    if let Some(close) = item.as_menuitem() {
                        close.set_text(close_tab_title())?;
                    }
                }
                GO_TO_TAB => {
                    if let Some(select) = item.as_submenu() {
                        select.set_text(go_to_tab_title())?;
                    }
                }
                GO_TO_VIEW => {
                    if let Some(view) = item.as_submenu() {
                        view.set_text(go_to_view_title())?;
                    }
                }
                _ => {}
            }
        }
    }
    Ok(())
}

/// The window in front: the main one, or a linked computer's
fn front(app: &AppHandle<Wry>) -> String {
    app.webview_windows().into_values().find(|w| w.is_focused().unwrap_or(false)).map_or_else(|| "main".into(), |w| w.label().to_string())
}

pub fn handle_tab_shortcut(app: &AppHandle<Wry>, event: MenuEvent) {
    let id = event.id().as_ref();
    if let Some(number) = id.strip_prefix(SELECT_VIEW).and_then(|n| n.parse::<u8>().ok()) {
        let _ = app.emit_to(front(app).as_str(), "view-shortcut", number);
        return;
    }
    let index = if id == CLOSE_TAB {
        None
    } else if let Some(number) = id.strip_prefix(SELECT_TAB).and_then(|n| n.parse::<u8>().ok()) {
        Some(number)
    } else {
        return;
    };
    let _ = app.emit_to(front(app).as_str(), "pane-tab-shortcut", index);
}
