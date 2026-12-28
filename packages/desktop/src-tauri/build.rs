fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "notify_inbox",
        "get_daemon_status",
        "enable_custom_titlebar",
        "check_for_update",
        "install_update",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to build Hitch desktop");
}
