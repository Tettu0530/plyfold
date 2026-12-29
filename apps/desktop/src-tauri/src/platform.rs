//! Showing a file in the file manager, and opening a file, folder or link with the default app

use std::path::Path;

/// Select a file in Finder / File Explorer
pub fn reveal(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg("-R").arg(path).spawn().map(|_| ())
    }
    #[cfg(not(target_os = "macos"))]
    {
        opener::reveal(path).map_err(std::io::Error::other)
    }
}

/// Open a folder, file or http(s) link with the default app
pub fn open(target: &str) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(target).spawn().map(|_| ())
    }
    #[cfg(not(target_os = "macos"))]
    {
        opener::open(target).map_err(std::io::Error::other)
    }
}
