//! The page that phones open. A build with the feature `page` carries it (build.rs); others say what is missing

use plyfold_i18n::tr;

pub const BUILT_IN: bool = cfg!(feature = "page");

#[cfg(feature = "page")]
static FILES: &[(&str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/page.rs"));

#[cfg(feature = "page")]
pub fn file(name: &str) -> Option<Vec<u8>> {
    FILES.iter().find(|(n, _)| *n == name).map(|(_, bytes)| bytes.to_vec())
}

#[cfg(not(feature = "page"))]
pub fn file(name: &str) -> Option<Vec<u8>> {
    let html = || format!("<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><p>{}</p>", missing());
    (name == "remote.html").then(|| html().into_bytes())
}

pub fn missing() -> String {
    tr!(
        "このビルドには、スマートフォン用のページが含まれていません。スマートフォンから接続するには、--features page を指定したビルドが必要です。ほかのコンピューターの Plyfold からは接続できます。",
        "This build does not have the page for phones. To use it from a phone, build it with --features page. Plyfold on another computer can use it.",
        "此构建不包含手机页面。要在手机上使用，请使用 --features page 构建。其他电脑上的 Plyfold 可以使用。",
        "Esta compilación no incluye la página para teléfonos. Para usarla desde un teléfono, compílala con --features page. Plyfold en otro equipo sí puede usarla.",
        "Esta compilação não inclui a página para telefones. Para usar em um telefone, compile com --features page. O Plyfold em outro computador pode usá-la.",
        "Cette version ne contient pas la page pour téléphones. Pour l'utiliser depuis un téléphone, compilez-la avec --features page. Plyfold sur un autre ordinateur peut l'utiliser.",
        "이 빌드에는 휴대폰용 페이지가 없습니다. 휴대폰에서 사용하려면 --features page로 빌드하세요. 다른 컴퓨터의 Plyfold에서는 사용할 수 있습니다.",
        "В этой сборке нет страницы для телефонов. Чтобы пользоваться с телефона, соберите её с --features page. Plyfold на другом компьютере может её использовать."
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn there_is_something_to_open_in_any_build() {
        assert!(super::file("remote.html").is_some());
        assert!(super::file("index.html").is_none());
        #[cfg(feature = "page")]
        assert!(super::file("remote/sw.js").is_some() && super::FILES.iter().any(|(n, _)| n.starts_with("assets/") && n.ends_with(".js")));
    }
}
