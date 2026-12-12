//! Build script.
//!
//! The app's own commands are declared as an **ACL manifest** because the shell's window loads the UI
//! from the local backend (`http://127.0.0.1:<port>/`, see `main.rs`) instead of the bundled assets.
//! Tauri treats that page as a remote origin, and a remote origin may only invoke commands an explicit
//! capability grants — without this manifest there are no `allow-<command>` permissions to grant and
//! every `invoke` from the page is rejected (the UI would load and then silently lose the shell: no
//! tray actions, no app list, no backend restart). The generated permissions are granted in
//! `capabilities/main-window.json`, which also carries `remote.urls` for the loopback origin.
fn main() {
    const COMMANDS: &[&str] = &[
        "get_apps",
        "launch_app",
        "set_window_mode",
        "set_pinned",
        "hide_window",
        "get_hotkey",
        "set_hotkey",
        "get_settings",
        "set_setting",
        "reset_settings",
        "get_settings_schema",
        "get_settings_path",
        "refresh_shell_language",
        "backend_status",
        "backend_ensure",
        "backend_health",
        "backend_log_tail",
        "open_dashboard_web",
        "open_capsule",
        "pick_directory",
        "open_in_finder",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
