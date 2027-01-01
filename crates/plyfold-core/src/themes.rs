//! Color themes a plugin declares (schema 7): a name, light or dark, and colors as hex values. Nothing else gets
//! through: no CSS, URL or script. What a theme leaves out follows from the colors it gives, and a theme whose text
//! could not be read (a permission request, an error) is refused.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// The most themes one plugin may add
pub const MAX_THEMES: usize = 16;
/// The least contrast (WCAG) of body text and of a button's label, and of every other text
const BODY: f64 = 4.5;
const OTHER: f64 = 3.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Scheme {
    Dark,
    Light,
}

/// A theme as the manifest writes it
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemeSpec {
    pub id: String,
    pub name: String,
    pub scheme: Scheme,
    pub colors: BTreeMap<String, String>,
}

/// A checked theme with every color filled in
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Theme {
    pub id: String,
    pub name: String,
    pub scheme: Scheme,
    /// CSS custom properties of the app (apps/desktop/src/themes.css) and their values
    pub colors: BTreeMap<&'static str, String>,
}

impl Theme {
    /// The window's background
    pub fn background(&self) -> [u8; 3] {
        self.colors.get("--background").and_then(|c| rgb(c)).unwrap_or_default()
    }
}

/// What a color falls back to when the theme does not give it
enum Fallback {
    Required,
    /// Another color of the theme
    Same(&'static str),
    /// Another color of the theme, this see-through (two hex digits)
    Faded(&'static str, &'static str),
    /// Plyfold's own for a dark and for a light theme
    Own(&'static str, &'static str),
}
use Fallback::{Faded, Own, Required, Same};

/// Every color a theme can set: its name in the manifest, the custom property, and the fallback. A color follows only
/// ones above it
const COLORS: [(&str, &str, Fallback); 31] = [
    ("background", "--background", Required),
    ("foreground", "--foreground", Required),
    ("card", "--card", Required),
    ("muted", "--muted", Required),
    ("muted_foreground", "--muted-foreground", Required),
    ("popover", "--popover", Same("card")),
    ("sidebar", "--sidebar", Same("card")),
    ("border", "--border", Faded("foreground", "26")),
    ("input", "--input", Faded("foreground", "40")),
    ("primary", "--plyfold-primary", Same("foreground")),
    ("primary_foreground", "--plyfold-primary-foreground", Same("background")),
    ("hover", "--plyfold-hover", Same("muted")),
    ("focus", "--plyfold-focus", Same("muted_foreground")),
    ("terminal", "--terminal", Same("background")),
    ("command", "--command", Own("#60a5fa", "#1d4ed8")),
    ("working", "--state-working", Own("#34d399", "#046b4c")),
    ("permission", "--state-permission", Own("#fbbf24", "#7d5200")),
    ("stalled", "--state-stalled", Own("#fb923c", "#a83a08")),
    ("error", "--state-error", Own("#f87171", "#b91c1c")),
    ("syntax_comment", "--syntax-token-comment", Same("muted_foreground")),
    ("syntax_keyword", "--syntax-token-keyword", Own("#b8c4d6", "#3d5273")),
    ("syntax_string", "--syntax-token-string", Own("#bfcbb4", "#4a5c35")),
    ("syntax_constant", "--syntax-token-constant", Own("#d8c6aa", "#74521c")),
    ("syntax_function", "--syntax-token-function", Same("foreground")),
    ("syntax_parameter", "--syntax-token-parameter", Same("foreground")),
    ("syntax_punctuation", "--syntax-token-punctuation", Same("muted_foreground")),
    // Not for a theme to set
    ("", "--mention-agent", Own("#b9a2ff", "#5b21b6")),
    ("", "--mention-computer", Own("#3ad4e6", "#0b5568")),
    ("", "--mention-skill", Own("#f792c9", "#9d174d")),
    ("", "--shadow-color", Own("#00000073", "#00000024")),
    ("", "--scrim", Own("#00000073", "#00000033")),
];
/// Lines may be see-through; text and surfaces may not
const TRANSLUCENT: [&str; 2] = ["border", "input"];

/// Check a theme and fill in what it leaves out
pub fn resolve(spec: ThemeSpec) -> Result<Theme, String> {
    if !crate::plugins::valid_name(&spec.id) {
        return Err("id: use lowercase letters, digits and hyphens".into());
    }
    if spec.name.trim().is_empty() || spec.name.chars().count() > 40 {
        return Err("name must be 1 to 40 characters".into());
    }
    for (name, value) in &spec.colors {
        if name.is_empty() || !COLORS.iter().any(|(n, ..)| n == name) {
            let known: Vec<&str> = COLORS.iter().map(|(n, ..)| *n).filter(|n| !n.is_empty()).collect();
            return Err(format!("unknown color \"{name}\" (use {})", known.join(", ")));
        }
        let translucent = TRANSLUCENT.contains(&name.as_str());
        if rgb(value).is_none() || (value.len() == 9 && !translucent) {
            return Err(format!("{name}: \"{value}\" is not a color written as #rrggbb{}", if translucent { " or #rrggbbaa" } else { "" }));
        }
    }
    let mut named: BTreeMap<&str, String> = BTreeMap::new();
    let mut colors = BTreeMap::new();
    for (name, property, fallback) in &COLORS {
        let value = match (spec.colors.get(*name), fallback) {
            (Some(v), _) => v.to_ascii_lowercase(),
            (None, Required) => return Err(format!("{name} is missing")),
            (None, Same(other)) => named[other].clone(),
            (None, Faded(other, alpha)) => format!("{}{alpha}", named[other]),
            (None, Own(dark, light)) => (if spec.scheme == Scheme::Dark { *dark } else { *light }).to_string(),
        };
        named.insert(name, value.clone());
        colors.insert(*property, value);
    }
    let readable = |text: &str, surface: &str, least: f64| {
        let ratio = contrast(&named[text], &named[surface]);
        // Shown rounded down, so a ratio just short of the limit does not read as the limit
        let shown = (ratio * 10.0).floor() / 10.0;
        if ratio < least {
            Err(format!("{text} ({}) on {surface} ({}) has a contrast of {shown:.1}, and needs {least}", named[text], named[surface]))
        } else {
            Ok(())
        }
    };
    for surface in ["background", "card", "popover", "sidebar", "muted", "hover"] {
        readable("foreground", surface, BODY)?;
        for text in ["muted_foreground", "command", "working", "permission", "stalled", "error"] {
            readable(text, surface, OTHER)?;
        }
    }
    readable("primary_foreground", "primary", BODY)?;
    readable("foreground", "terminal", BODY)?;
    for text in named.keys().filter(|n| n.starts_with("syntax_")) {
        readable(text, "background", OTHER)?;
        readable(text, "card", OTHER)?;
    }
    Ok(Theme { id: spec.id, name: spec.name.trim().to_string(), scheme: spec.scheme, colors })
}

/// The red, green and blue of `#rrggbb` or `#rrggbbaa`
fn rgb(color: &str) -> Option<[u8; 3]> {
    let hex = color.strip_prefix('#')?;
    if !matches!(hex.len(), 6 | 8) || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let part = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    Some([part(0)?, part(2)?, part(4)?])
}

fn luminance(color: &str) -> f64 {
    let [r, g, b] = rgb(color).unwrap_or_default().map(|c| {
        let c = f64::from(c) / 255.0;
        if c <= 0.03928 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
    });
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

fn contrast(a: &str, b: &str) -> f64 {
    let (a, b) = (luminance(a), luminance(b));
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn spec(colors: serde_json::Value) -> ThemeSpec {
        let mut all = json!({ "background": "#101020", "foreground": "#FFFFFF", "card": "#202040", "muted": "#303060", "muted_foreground": "#c0c0e0" });
        for (k, v) in colors.as_object().unwrap() {
            all[k] = v.clone();
        }
        serde_json::from_value(json!({ "id": "dusk", "name": "Dusk", "scheme": "dark", "colors": all })).unwrap()
    }

    #[test]
    fn fills_in_what_a_theme_leaves_out() {
        let t = resolve(spec(json!({ "primary": "#ff80c0", "border": "#ffffff20" }))).unwrap();
        assert_eq!(t.background(), [0x10, 0x10, 0x20]);
        assert_eq!(t.colors["--foreground"], "#ffffff");
        assert_eq!(t.colors["--popover"], "#202040");
        assert_eq!(t.colors["--sidebar"], "#202040");
        assert_eq!(t.colors["--terminal"], "#101020");
        assert_eq!(t.colors["--plyfold-primary"], "#ff80c0");
        assert_eq!(t.colors["--plyfold-primary-foreground"], "#101020");
        assert_eq!(t.colors["--border"], "#ffffff20");
        assert_eq!(t.colors["--input"], "#ffffff40");
        assert_eq!(t.colors["--state-error"], "#f87171");
        assert_eq!(t.colors.len(), COLORS.len());
    }

    #[test]
    fn takes_only_hex_colors_it_knows() {
        for (colors, why) in [
            (json!({ "background": "red" }), "not a color"),
            (json!({ "background": "url(https://x)" }), "not a color"),
            (json!({ "background": "#101020;}" }), "not a color"),
            (json!({ "background": "#10102080" }), "not a color"),
            (json!({ "backdrop": "#101020" }), "unknown color"),
            (json!({ "": "#101020" }), "unknown color"),
        ] {
            let e = resolve(spec(colors)).unwrap_err();
            assert!(e.contains(why), "{e}");
        }
        let mut missing = spec(json!({}));
        missing.colors.remove("card");
        assert_eq!(resolve(missing).unwrap_err(), "card is missing");
        let mut name = spec(json!({}));
        name.id = "Dusk!".into();
        assert!(resolve(name).unwrap_err().starts_with("id:"));
    }

    #[test]
    fn refuses_text_that_cannot_be_read() {
        let e = resolve(spec(json!({ "foreground": "#606080" }))).unwrap_err();
        assert!(e.starts_with("foreground (#606080) on background"), "{e}");
        // A state color the theme did not give is checked too
        let e = resolve(spec(json!({ "permission": "#202040" }))).unwrap_err();
        assert!(e.starts_with("permission (#202040)"), "{e}");
        let e = resolve(spec(json!({ "primary": "#ffffff", "primary_foreground": "#eeeeee" }))).unwrap_err();
        assert!(e.contains("on primary"), "{e}");
    }
}
