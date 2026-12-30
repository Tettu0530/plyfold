//! With the feature `page`: put the page that phones open (built by `npm run build` in apps/desktop) into the program.
//! Only what `remote.html` leads to is taken; the desktop app's own files stay out

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    if std::env::var_os("CARGO_FEATURE_PAGE").is_none() {
        return;
    }
    let dist = Path::new(&std::env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../../apps/desktop/dist");
    println!("cargo::rerun-if-changed={}", dist.display());
    let Ok(dist) = dist.canonicalize().and_then(|d| std::fs::metadata(d.join("remote.html")).map(|_| d)) else {
        println!("cargo::error=The feature `page` needs the built page. First run in apps/desktop: npm ci && npm run build");
        return;
    };
    let assets = names(&dist.join("assets"));
    let mut taken = BTreeSet::from(["remote.html".to_string()]);
    taken.extend(names(&dist.join("remote")).into_iter().map(|n| format!("remote/{n}")));
    let mut look: Vec<String> = taken.iter().cloned().collect();
    while let Some(file) = look.pop() {
        if !["html", "js", "css", "webmanifest"].iter().any(|e| file.ends_with(&format!(".{e}"))) {
            continue;
        }
        let text = std::fs::read_to_string(dist.join(&file)).unwrap();
        // The names carry a hash, so one is never found by chance
        for name in assets.iter().filter(|n| text.contains(n.as_str())) {
            let name = format!("assets/{name}");
            if taken.insert(name.clone()) {
                look.push(name);
            }
        }
    }
    let list: String = taken.iter().map(|n| format!("({n:?}, include_bytes!({:?}).as_slice()),\n", dist.join(n))).collect();
    std::fs::write(PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("page.rs"), format!("&[{list}]")).unwrap();
}

fn names(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).collect()
}
