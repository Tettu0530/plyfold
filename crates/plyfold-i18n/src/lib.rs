//! Language of the text the engine shows in the UI (errors, notices). The desktop app switches it with set_lang to match the UI language
//!
//!   tr!("セッション {id} がありません", "Session {id} not found", "会话 {id} 不存在", "No se encontró la sesión {id}", "Sessão {id} não encontrada", "Session {id} introuvable")
//!   #[error("{}", tr!("セッション {} がありません", "Session {} not found", "会话 {} 不存在", "No se encontró la sesión {}", "Sessão {} não encontrada", "Session {} introuvable", .0))]   // also works inside thiserror
//!
//! Japanese, English, Simplified Chinese, Spanish, Portuguese, and French text is written side by side, so every language sits right at the call site. To add a language, add an argument

use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Ja,
    En,
    Zh,
    Es,
    Pt,
    Fr,
}

static LANG: AtomicU8 = AtomicU8::new(0);

/// "ja" / "en" / "zh" / "es" / "pt" / "fr" (anything else means English)
pub fn set_lang(code: &str) {
    let l = if code.starts_with("ja") {
        0
    } else if code.starts_with("zh") {
        2
    } else if code.starts_with("es") {
        3
    } else if code.starts_with("pt") {
        4
    } else if code.starts_with("fr") {
        5
    } else {
        1
    };
    LANG.store(l, Ordering::Relaxed);
}

pub fn lang() -> Lang {
    match LANG.load(Ordering::Relaxed) {
        0 => Lang::Ja,
        2 => Lang::Zh,
        3 => Lang::Es,
        4 => Lang::Pt,
        5 => Lang::Fr,
        _ => Lang::En,
    }
}

pub fn is_en() -> bool {
    lang() == Lang::En
}

/// Formats the text for the current language with format!. `tr!(ja, en, zh, es, pt, fr, args...)` (none of the six texts may be omitted)
#[macro_export]
macro_rules! tr {
    ($ja:literal, $en:literal, $zh:literal, $es:literal, $pt:literal, $fr:literal $(, $arg:expr)* $(,)?) => {
        match $crate::lang() {
            $crate::Lang::Ja => format!($ja $(, $arg)*),
            $crate::Lang::En => format!($en $(, $arg)*),
            $crate::Lang::Zh => format!($zh $(, $arg)*),
            $crate::Lang::Es => format!($es $(, $arg)*),
            $crate::Lang::Pt => format!($pt $(, $arg)*),
            $crate::Lang::Fr => format!($fr $(, $arg)*),
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_language_and_captures_names() {
        let n = 3;
        set_lang("ja");
        assert_eq!(tr!("{n} 件", "{n} items", "{n} 项", "{n} elementos", "{n} itens", "{n} éléments"), "3 件");
        set_lang("en");
        assert_eq!(tr!("{n} 件", "{n} items", "{n} 项", "{n} elementos", "{n} itens", "{n} éléments"), "3 items");
        assert_eq!(tr!("{} と {}", "{} and {}", "{} 和 {}", "{} y {}", "{} e {}", "{} et {}", 1, 2), "1 and 2");
        set_lang("zh-CN");
        assert_eq!(tr!("{n} 件", "{n} items", "{n} 项", "{n} elementos", "{n} itens", "{n} éléments"), "3 项");
        set_lang("es-ES");
        assert_eq!(tr!("{n} 件", "{n} items", "{n} 项", "{n} elementos", "{n} itens", "{n} éléments"), "3 elementos");
        set_lang("pt-BR");
        assert_eq!(tr!("{n} 件", "{n} items", "{n} 项", "{n} elementos", "{n} itens", "{n} éléments"), "3 itens");
        set_lang("fr-FR");
        assert_eq!(tr!("{n} 件", "{n} items", "{n} 项", "{n} elementos", "{n} itens", "{n} éléments"), "3 éléments");
        set_lang("ja");
    }
}
