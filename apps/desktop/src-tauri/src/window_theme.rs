//! The window around the web page, in the colors of the theme picked in Settings → Appearance: its background (seen before
//! the page is drawn and at the edges while resizing) and whether the OS draws it light or dark

use plyfold_core::plugins::valid_name;
use plyfold_core::themes::{Scheme, Theme as PluginTheme};
use tauri::window::Color;
use tauri::{Theme, WebviewWindow};

/// Each theme's `--background` (apps/desktop/src/themes.css) and whether it is a light one
const THEMES: [(&str, Color, Theme); 11] = [
    ("dark", Color(0x0a, 0x0a, 0x0a, 0xff), Theme::Dark),
    ("black", Color(0x00, 0x00, 0x00, 0xff), Theme::Dark),
    ("midnight", Color(0x0d, 0x11, 0x17, 0xff), Theme::Dark),
    ("espresso", Color(0x18, 0x14, 0x12, 0xff), Theme::Dark),
    ("neon", Color(0x12, 0x06, 0x1f, 0xff), Theme::Dark),
    ("retro", Color(0x02, 0x0a, 0x04, 0xff), Theme::Dark),
    ("lagoon", Color(0x00, 0x22, 0x2e, 0xff), Theme::Dark),
    ("light", Color(0xff, 0xff, 0xff, 0xff), Theme::Light),
    ("paper", Color(0xfb, 0xf8, 0xf1, 0xff), Theme::Light),
    ("bubblegum", Color(0xff, 0xf0, 0xf8, 0xff), Theme::Light),
    ("citrus", Color(0xff, 0xf7, 0xc2, 0xff), Theme::Light),
];
/// Light or Dark, as the OS is set
const SYSTEM: &str = "system";

/// A theme of this app, or the name of a plugin's (`plugin:<plugin>/<theme>`), which may have been removed since
pub(crate) fn is_known(name: &str) -> bool {
    let plugin = name.strip_prefix("plugin:").and_then(|n| n.split_once('/'));
    name == SYSTEM || THEMES.iter().any(|(id, ..)| *id == name) || plugin.is_some_and(|(p, t)| valid_name(p) && valid_name(t))
}

fn colors(name: &str) -> (Color, Theme) {
    THEMES.iter().find(|(id, ..)| *id == name).map(|(_, color, theme)| (*color, *theme)).unwrap_or((THEMES[0].1, THEMES[0].2))
}

/// `plugin` is the theme itself when `name` is a plugin's and the plugin has it; without it the default is used
pub(crate) fn apply(window: &WebviewWindow, name: &str, plugin: Option<PluginTheme>) {
    if name == SYSTEM {
        let _ = window.set_theme(None);
        system_changed(window, window.theme().unwrap_or(Theme::Dark));
    } else {
        let (color, theme) = match plugin {
            Some(t) => {
                let [r, g, b] = t.background();
                (Color(r, g, b, 0xff), if t.scheme == Scheme::Light { Theme::Light } else { Theme::Dark })
            }
            None => colors(name),
        };
        let _ = window.set_theme(Some(theme));
        let _ = window.set_background_color(Some(color));
    }
}

/// The OS switched between light and dark while the theme follows it
pub(crate) fn system_changed(window: &WebviewWindow, theme: Theme) {
    let _ = window.set_background_color(Some(colors(if theme == Theme::Light { "light" } else { "dark" }).0));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_colors_of_the_page() {
        let css = include_str!("../../src/themes.css");
        assert_eq!(css.matches("--background: ").count(), THEMES.len());
        for (id, Color(r, g, b, _), _) in THEMES {
            let block = css.split_once(&format!("[data-theme=\"{id}\"] {{")).expect(id).1;
            let background = block.split_once("--background: ").unwrap().1.split_once(';').unwrap().0;
            assert_eq!(background, format!("#{r:02x}{g:02x}{b:02x}"), "{id}");
        }
        assert!(is_known("system") && is_known("paper") && !is_known("solar"));
        assert!(is_known("plugin:colors/dusk") && !is_known("plugin:colors") && !is_known("plugin:../x/dusk"));
    }
}
