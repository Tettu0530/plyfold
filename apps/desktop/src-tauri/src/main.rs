// On Windows a release build is a GUI program: without this the system opens a Command Prompt window beside the app.
// Debug builds keep the console for their logs
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if plyfold_desktop_lib::ran_as_session_mailbox() {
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
