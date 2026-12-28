use super::*;

#[test]
fn window_is_hidden_until_ready_and_ipc_is_local_to_main() -> Result<()> {
    assert!(desktop_context("10.0.0.1:9797".parse()?).is_err());
    let context = desktop_context("127.0.0.1:9797".parse()?)?;
    let config = context.config();
    assert_eq!(config.identifier, "com.hitch.desktop");
    assert_eq!(config.product_name.as_deref(), Some("Hitch"));
    assert_eq!(config.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
    assert!(config.bundle.active);
    assert_eq!(
        config.bundle.license_file.as_deref(),
        Some(std::path::Path::new("../../../LICENSE"))
    );
    assert!(context.default_window_icon().is_some());
    let window = &config.app.windows[0];
    assert_eq!(window.label, "main");
    assert!(!window.create && !window.visible && config.app.with_global_tauri);
    assert_eq!((window.width, window.height), (1320., 860.));
    assert_eq!(
        (window.min_width, window.min_height),
        (Some(960.), Some(640.))
    );
    let url = tauri::Url::parse("http://127.0.0.1:9797/")?;
    assert_eq!(window.url, WebviewUrl::External(url.clone()));
    assert_eq!(config.build.dev_url.as_ref(), Some(&url));
    assert_eq!(config.build.frontend_dist, Some(FrontendDist::Url(url)));
    let acl: serde_json::Value =
        serde_json::from_str(include_str!("../capabilities/default.json"))?;
    assert_eq!(acl["windows"], serde_json::json!(["main"]));
    assert_eq!(acl["local"], true);
    assert!(acl.get("remote").is_none());
    assert_eq!(
        acl["permissions"],
        serde_json::json!([
            "allow-notify-inbox",
            "allow-get-daemon-status",
            "allow-enable-custom-titlebar",
            "allow-check-for-update",
            "allow-install-update",
            "core:window:allow-minimize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-internal-toggle-maximize",
            "core:window:allow-close",
            "core:window:allow-start-dragging",
            "core:window:allow-is-maximized",
            "core:window:allow-is-fullscreen",
            "core:event:allow-listen",
            "core:event:allow-unlisten"
        ])
    );
    let perms = acl["permissions"].as_array().expect("permissions array");
    assert!(
        !perms.contains(&serde_json::json!("core:event:default")),
        "core:event:default must stay narrowed to allow-listen/allow-unlisten"
    );
    Ok(())
}

#[test]
fn platform_window_chrome_keeps_initial_decorations_on_win_linux_and_overlay_on_macos() -> Result<()>
{
    let context = desktop_context("127.0.0.1:9797".parse()?)?;
    let mut win_cfg = context.config().app.windows[0].clone();

    apply_platform_window_chrome(&mut win_cfg, false);
    assert!(
        win_cfg.decorations,
        "Windows/Linux must keep native decorations until new frontend completes handshake"
    );

    apply_platform_window_chrome(&mut win_cfg, true);
    assert!(win_cfg.decorations);
    assert_eq!(win_cfg.title_bar_style, TitleBarStyle::Overlay);
    assert!(win_cfg.hidden_title);
    let pos = win_cfg
        .traffic_light_position
        .as_ref()
        .expect("macOS traffic light position");
    assert_eq!((pos.x, pos.y), (MACOS_TRAFFIC_LIGHT_X, MACOS_TRAFFIC_LIGHT_Y));
    assert_eq!((pos.x, pos.y), (14.0, 26.0));
    assert_eq!(
        MACOS_TRAFFIC_LIGHT_BUTTON_HEIGHT + MACOS_TRAFFIC_LIGHT_Y,
        DESKTOP_TITLEBAR_HEIGHT
    );
    Ok(())
}

#[test]
fn macos_reopen_restores_hidden_minimized_or_destroyed_main_window() {
    // Hidden after close button (no visible windows) -> show existing window.
    assert_eq!(
        macos_reopen_action(false, true, false, false),
        MainWindowRestoreAction::ShowExisting
    );
    // Minimized -> unminimize + show + focus existing window.
    assert_eq!(
        macos_reopen_action(false, true, true, true),
        MainWindowRestoreAction::ShowExisting
    );
    assert_eq!(
        macos_reopen_action(true, true, true, true),
        MainWindowRestoreAction::ShowExisting
    );
    // Main window hidden even if another flag reports visible -> show existing.
    assert_eq!(
        macos_reopen_action(true, true, false, false),
        MainWindowRestoreAction::ShowExisting
    );
    // Main window destroyed -> rebuild and show.
    assert_eq!(
        macos_reopen_action(false, false, false, false),
        MainWindowRestoreAction::RebuildAndShow
    );
    assert_eq!(
        macos_reopen_action(true, false, false, false),
        MainWindowRestoreAction::RebuildAndShow
    );
    // Already visible and unminimized -> no-op.
    assert_eq!(
        macos_reopen_action(true, true, true, false),
        MainWindowRestoreAction::Noop
    );
}

#[test]
fn desktop_chrome_capability_script_and_handshake_policy_are_strict() {
    assert_eq!(desktop_chrome_platform("windows"), "windows");
    assert_eq!(desktop_chrome_platform("macos"), "macos");
    assert_eq!(desktop_chrome_platform("linux"), "linux");
    assert_eq!(desktop_chrome_platform("freebsd"), "linux");

    let win_script = desktop_chrome_init_script("windows");
    assert!(win_script.contains("window.__HITCH_DESKTOP_CHROME__"));
    assert!(win_script.contains("version: 1"));
    assert!(win_script.contains("platform: \"windows\""));

    let mac_script = desktop_chrome_init_script("macos");
    assert!(mac_script.contains("platform: \"macos\""));

    assert_eq!(custom_titlebar_handshake_action("main", false), Ok(true));
    assert_eq!(custom_titlebar_handshake_action("main", true), Ok(false));
    assert!(custom_titlebar_handshake_action("other", false).is_err());
    assert!(custom_titlebar_handshake_action("other", true).is_err());
}

#[test]
fn same_window_reload_restores_native_decorations_until_handshake_succeeds() -> Result<()> {
    let mut decorated = true;

    // 1. Initial Windows/Linux handshake hides native decorations and returns Ok(true).
    let accepted = handle_enable_custom_titlebar("main", false, |value| {
        decorated = value;
        Ok(())
    })?;
    assert!(accepted);
    assert!(
        !decorated,
        "successful Windows/Linux handshake must hide native border"
    );

    // 2. Reloading the same window starts a new document: PageLoadEvent::Started restores native border.
    let restored = handle_page_load_decorations("main", PageLoadEvent::Started, false, |value| {
        decorated = value;
        Ok(())
    })?;
    assert!(restored);
    assert!(
        decorated,
        "PageLoadEvent::Started must restore native decorations before new document handshake"
    );

    // 3. PageLoadEvent::Finished without a handshake keeps native decorations intact.
    let finished_changed =
        handle_page_load_decorations("main", PageLoadEvent::Finished, false, |value| {
            decorated = value;
            Ok(())
        })?;
    assert!(!finished_changed);
    assert!(decorated);

    // 4. Failed handshake (set_decorations error or non-main window) keeps native decorations intact.
    assert!(
        handle_enable_custom_titlebar("main", false, |_| Err(tauri::Error::Io(
            std::io::Error::other("simulated decoration failure"),
        )))
        .is_err()
    );
    assert!(decorated);
    assert!(
        handle_enable_custom_titlebar("secondary", false, |value| {
            decorated = value;
            Ok(())
        })
        .is_err()
    );
    assert!(decorated);

    // 5. Subsequent valid handshake returns Ok(true) and hides decorations again.
    let reaccepted = handle_enable_custom_titlebar("main", false, |value| {
        decorated = value;
        Ok(())
    })?;
    assert!(reaccepted);
    assert!(!decorated);

    // 6. macOS Overlay never toggles decorations on reload or handshake, while handshake returns Ok(true).
    let mut macos_calls = 0usize;
    assert!(!handle_page_load_decorations(
        "main",
        PageLoadEvent::Started,
        true,
        |_| {
            macos_calls += 1;
            Ok(())
        }
    )?);
    assert!(handle_enable_custom_titlebar("main", true, |_| {
        macos_calls += 1;
        Ok(())
    })?);
    assert_eq!(macos_calls, 0);
    Ok(())
}

#[test]
fn macos_menu_action_mapping_is_exact_and_scoped() {
    assert_eq!(MENU_ACTION_EVENT, "hitch://menu-action");
    assert_eq!(menu_action_for_id("menu-settings"), Some("settings"));
    assert_eq!(menu_action_for_id("menu-new-chat"), Some("new-chat"));
    assert_eq!(
        menu_action_for_id("menu-toggle-sidebar"),
        Some("toggle-sidebar")
    );
    assert_eq!(
        menu_action_for_id("menu-command-palette"),
        Some("command-palette")
    );
    assert_eq!(menu_action_for_id("toggle"), None);
    assert_eq!(menu_action_for_id("quit"), None);
}

#[test]
fn occupied_wake_shortcut_is_nonfatal() {
    use tauri_plugin_global_shortcut::Shortcut;
    assert_eq!(
        WAKE.parse::<Shortcut>().unwrap(),
        "CommandOrControl+Shift+KeyH".parse().unwrap()
    );
    let conflict = tauri_plugin_global_shortcut::Error::GlobalHotkey("already registered".into());
    log_failure(WAKE, Err(conflict));
}

#[test]
fn tray_left_click_up_restores_main_window() {
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent, TrayIconId};
    use tauri::{PhysicalPosition, PhysicalSize, Position, Rect, Size};

    let position = PhysicalPosition::new(10.0, 20.0);
    let rect = Rect {
        position: Position::Physical(PhysicalPosition::new(0, 0)),
        size: Size::Physical(PhysicalSize::new(16, 16)),
    };
    let id = TrayIconId::new("main-tray");

    let left_up = TrayIconEvent::Click {
        id: id.clone(),
        position,
        rect,
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
    };
    assert!(should_restore_on_tray_event(&left_up));

    let left_down = TrayIconEvent::Click {
        id: id.clone(),
        position,
        rect,
        button: MouseButton::Left,
        button_state: MouseButtonState::Down,
    };
    assert!(!should_restore_on_tray_event(&left_down));

    let right_up = TrayIconEvent::Click {
        id: id.clone(),
        position,
        rect,
        button: MouseButton::Right,
        button_state: MouseButtonState::Up,
    };
    assert!(!should_restore_on_tray_event(&right_up));

    let double_click = TrayIconEvent::DoubleClick {
        id,
        position,
        rect,
        button: MouseButton::Left,
    };
    assert!(!should_restore_on_tray_event(&double_click));
}
