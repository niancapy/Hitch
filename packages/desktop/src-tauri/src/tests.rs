use super::*;

#[test]
fn local_build_has_no_updater_and_reports_its_current_version() -> Result<()> {
    let config: tauri::Config = serde_json::from_str(include_str!("../tauri.conf.json"))?;
    let defaults: tauri_plugin_updater::Config =
        serde_json::from_value(config.plugins.0["updater"].clone())?;
    assert!(defaults.pubkey.is_empty() && defaults.endpoints.is_empty());
    assert!(!updater::is_updater_configured(&config));
    let snapshot = updater::unconfigured_snapshot(config.version.as_deref().unwrap());
    assert!(!snapshot.configured && !snapshot.available);
    assert_eq!(snapshot.current_version, env!("CARGO_PKG_VERSION"));
    Ok(())
}

#[test]
fn updater_registration_requires_a_complete_release_overlay() -> Result<()> {
    use serde_json::json;

    let mut config: tauri::Config = serde_json::from_str(include_str!("../tauri.conf.json"))?;
    config.plugins.0.remove("updater");
    assert!(!updater::is_updater_configured(&config));
    for value in [
        json!(null),
        json!({}),
        json!({"pubkey": "key"}),
        json!({"endpoints": ["https://example.org"]}),
        json!({"pubkey": "key", "endpoints": []}),
        json!({"pubkey": "key", "endpoints": ["https://example.org", ""]}),
        json!({"pubkey": " ", "endpoints": ["https://example.org"]}),
    ] {
        config.plugins.0.insert("updater".into(), value);
        assert!(!updater::is_updater_configured(&config));
    }
    config.plugins.0.insert(
        "updater".into(),
        json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXkgMDAwMDAwMDAwMDAwMDAwMQpSV1FCQUFBQUFBQUFBTEZpOE5NeW9EY3U0WmIzZU9LK1lLUVo0QklxZ2M5YmRwQ1hKeEZKQ1V1cwo=",
            "endpoints": ["https://example.org/latest.json"],
            "windows": {"installMode": "passive"}
        }),
    );
    assert!(updater::is_updater_configured(&config));
    Ok(())
}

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
    assert_eq!(window.decorations, cfg!(target_os = "macos"));
    assert!(window.resizable && window.shadow);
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
fn window_starts_frameless_on_windows_and_linux_with_native_overlay_on_macos() -> Result<()> {
    let context = desktop_context("127.0.0.1:9797".parse()?)?;
    let mut win_cfg = context.config().app.windows[0].clone();

    apply_platform_window_chrome(&mut win_cfg, false);
    assert!(!win_cfg.decorations);

    apply_platform_window_chrome(&mut win_cfg, true);
    assert!(win_cfg.decorations);
    assert_eq!(win_cfg.title_bar_style, TitleBarStyle::Overlay);
    assert!(win_cfg.hidden_title);
    let pos = win_cfg
        .traffic_light_position
        .as_ref()
        .expect("macOS traffic light position");
    assert_eq!(
        (pos.x, pos.y),
        (MACOS_TRAFFIC_LIGHT_X, MACOS_TRAFFIC_LIGHT_Y)
    );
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
fn desktop_chrome_capability_script_identifies_the_platform() {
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
}

#[test]
fn page_load_only_shows_the_window_once_without_a_titlebar_handshake() {
    let first_load = AtomicBool::new(true);
    for initial in [true, false] {
        assert!(!should_show_on_page_load(
            PageLoadEvent::Started,
            &first_load
        ));
        assert_eq!(
            should_show_on_page_load(PageLoadEvent::Finished, &first_load),
            initial
        );
    }
}

#[test]
fn titlebar_handshake_is_main_only_and_idempotent() -> Result<()> {
    let no_read = || panic!("unexpected decoration query");
    let no_write = |_| panic!("unexpected decoration change");
    for is_macos in [false, true] {
        assert!(handle_enable_custom_titlebar("secondary", is_macos, no_read, no_write).is_err());
    }
    assert!(handle_enable_custom_titlebar(
        "main", true, no_read, no_write
    )?);

    let decorated = std::cell::Cell::new(true);
    for _ in 0..2 {
        assert!(handle_enable_custom_titlebar(
            "main",
            false,
            || Ok(decorated.get()),
            |value| {
                assert!(decorated.replace(value), "redundant decoration change");
                Ok(())
            }
        )?);
        assert!(!decorated.get());
    }
    Ok(())
}

#[test]
fn titlebar_handshake_propagates_window_errors() {
    let failure = || tauri::Error::Io(std::io::Error::other("simulated decoration failure"));
    assert!(handle_enable_custom_titlebar("main", false, || Err(failure()), |_| panic!()).is_err());
    assert!(handle_enable_custom_titlebar("main", false, || Ok(true), |_| Err(failure())).is_err());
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

#[test]
fn bundle_ships_desktop_icons() -> Result<()> {
    let config: tauri::Config = serde_json::from_str(include_str!("../tauri.conf.json"))?;
    assert_eq!(
        config.bundle.icon,
        [
            "../icons/Hitch.ico",
            "icons/icon.icns",
            "icons/icon.png",
            "icons/128x128@2x.png",
            "icons/128x128.png",
            "icons/32x32.png",
        ]
    );
    for icon in config.bundle.icon {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(&icon);
        assert!(path.is_file(), "missing bundle icon {icon}");
    }
    Ok(())
}

async fn assert_dock_inset(png: &[u8], size: usize) -> Result<()> {
    use crate::process_cage::{ManagedChild, ManagedCommandSpec};
    use tokio::io::AsyncWriteExt;

    // Reuse the asset decoder since the desktop build doesn't enable Tauri's image-png feature.
    let spec = ManagedCommandSpec::new("node")
        .cwd(env!("CARGO_MANIFEST_DIR"))
        .args([
            "--input-type=module",
            "-e",
            r#"
            import { readFileSync } from 'node:fs';
            import { decodePng } from '../../../scripts/generate-desktop-icons.mjs';
            process.stdout.write(decodePng(readFileSync(0), Number(process.argv[1])));
        "#,
        ])
        .arg(size.to_string());
    let mut child = ManagedChild::spawn(spec)?;
    child.take_stdin().unwrap().write_all(png).await?;
    let output = child.wait_with_output().await?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout.len(), size * size * 4);

    let mut inset = [size; 4];
    for (index, pixel) in output.stdout.chunks_exact(4).enumerate() {
        let (x, y) = (index % size, index / size);
        let distances = [x, y, size - 1 - x, size - 1 - y];
        if distances.contains(&0) {
            assert_eq!(pixel[3], 0, "{size}px edge at ({x}, {y})");
        }
        // Measure the opaque plate independently of its soft shadow.
        if pixel[3] >= 240 {
            for (margin, distance) in inset.iter_mut().zip(distances) {
                *margin = (*margin).min(distance);
            }
        }
    }
    for margin in inset {
        assert!(
            (size * 6..=size * 15).contains(&(margin * 100)),
            "{size}px insets {inset:?}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn dock_icons_have_retina_frames_and_transparent_margins() -> Result<()> {
    let mut expected = std::collections::BTreeMap::from([
        ("icp4", 16),
        ("icp5", 32),
        ("icp6", 64),
        ("ic07", 128),
        ("ic08", 256),
        ("ic09", 512),
        ("ic10", 1024),
        ("ic11", 32),
        ("ic12", 64),
        ("ic13", 256),
        ("ic14", 512),
    ]);
    let number = |bytes: &[u8]| u32::from_be_bytes(bytes.try_into().unwrap()) as usize;
    let file = include_bytes!("../icons/icon.icns");
    assert_eq!(&file[..4], b"icns");
    assert_eq!(number(&file[4..8]), file.len());
    let mut chunks = &file[8..];
    while !chunks.is_empty() {
        let kind = std::str::from_utf8(&chunks[..4])?;
        let length = number(&chunks[4..8]);
        assert!((8..=chunks.len()).contains(&length), "invalid {kind} size");
        let png = &chunks[8..length];
        let size = expected.remove(kind).expect("unknown or duplicate frame");
        assert_eq!(&png[..16], b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "{kind}");
        assert_eq!(number(&png[16..20]), size, "{kind} width");
        assert_eq!(number(&png[20..24]), size, "{kind} height");
        if kind == "ic10" {
            assert_dock_inset(png, size).await?;
        }
        chunks = &chunks[length..];
    }
    assert!(expected.is_empty(), "missing frames {expected:?}");
    assert_dock_inset(include_bytes!("../icons/icon.png"), 512).await
}
