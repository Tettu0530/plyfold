// On Windows a release build is a GUI program: without this the system opens a Command Prompt window beside the app.
// Debug builds keep the console for their logs
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() == Some(std::ffi::OsStr::new("--session-mailbox")) {
        let mut args = args.filter_map(|arg| arg.into_string().ok());
        if let (Some(port), Some(session), Some(token), Some(key_file)) = (args.next().and_then(|arg| arg.parse().ok()), args.next(), args.next(), args.next())
        {
            let _ = plyfold_core::mailbox::run_stdio(port, session, token, key_file.into());
        }
        return;
    }
    // WebKitGTK's DMA-BUF renderer draws a blank window on some GPUs (NVIDIA's driver in particular). Turn it off unless
    // the user has set it either way
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // SAFETY: nothing else runs yet (single-threaded at the very start of main)
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
    }
    // From Finder (or a desktop launcher) the app gets a minimal PATH; take the login shell's so the agent CLIs can be found
    plyfold_desktop_lib::adopt_login_path();
    plyfold_desktop_lib::run()
}
