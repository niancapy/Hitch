mod daemon;
mod updater;

// Share only ManagedChild's implementation, keeping the ACP engine out of the desktop build.
#[path = "../../../../crates/hitchd-acp/src/process_cage/mod.rs"]
pub mod process_cage;

#[cfg(windows)]
const BACKGROUND_CREATION_FLAGS: u32 = windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
#[cfg(unix)]
const TERMINATION_SIGNALS: [nix::sys::signal::Signal; 2] =
    [nix::sys::signal::SIGTERM, nix::sys::signal::SIGKILL];

use std::sync::atomic::{AtomicBool, Ordering};

use daemon::{Daemon, DaemonStatusSnapshot};
#[cfg(target_os = "macos")]
use tauri::Emitter;
use tauri::menu::MenuBuilder;
#[cfg(target_os = "macos")]
use tauri::menu::{AboutMetadataBuilder, Menu, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::utils::config::{FrontendDist, LogicalPosition as ConfigLogicalPosition, WindowConfig};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, TitleBarStyle, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_notification::NotificationExt;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const WAKE: &str = "CmdOrCtrl+Shift+H";
const DESKTOP_CHROME_VERSION: u32 = 1;
const DESKTOP_TITLEBAR_HEIGHT: f64 = 40.0;
// tao 0.35.3 / wry 0.55.1 `inset_traffic_lights` resizes NSTitlebarContainerView to
// `close_rect.size.height + y` and AppKit vertically centers the buttons inside it
// (`center_y = (close_rect.size.height + y) / 2`). For a 40px titlebar with ~14pt
// standard button frame height, `y = 26.0` centers the traffic lights at y = 20pt.
const MACOS_TRAFFIC_LIGHT_BUTTON_HEIGHT: f64 = 14.0;
const MACOS_TRAFFIC_LIGHT_X: f64 = 14.0;
const MACOS_TRAFFIC_LIGHT_Y: f64 = DESKTOP_TITLEBAR_HEIGHT - MACOS_TRAFFIC_LIGHT_BUTTON_HEIGHT;
#[cfg(any(target_os = "macos", test))]
const MENU_ACTION_EVENT: &str = "hitch://menu-action";

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MainWindowRestoreAction {
    Noop,
    ShowExisting,
    RebuildAndShow,
}

#[cfg(any(target_os = "macos", test))]
fn macos_reopen_action(
    has_visible_windows: bool,
    main_window_exists: bool,
    main_window_visible: bool,
    main_window_minimized: bool,
) -> MainWindowRestoreAction {
    if !main_window_exists {
        return MainWindowRestoreAction::RebuildAndShow;
    }
    if !has_visible_windows || !main_window_visible || main_window_minimized {
        return MainWindowRestoreAction::ShowExisting;
    }
    MainWindowRestoreAction::Noop
}

fn desktop_chrome_platform(target_os: &str) -> &'static str {
    match target_os {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    }
}

fn desktop_chrome_init_script(platform: &str) -> String {
    format!(
        "window.__HITCH_DESKTOP_CHROME__ = Object.freeze({{ version: {DESKTOP_CHROME_VERSION}, platform: \"{platform}\" }});"
    )
}

fn custom_titlebar_handshake_action(
    window_label: &str,
    is_macos: bool,
) -> std::result::Result<bool, String> {
    if window_label != "main" {
        return Err("custom titlebar is restricted to the main window".into());
    }
    Ok(!is_macos)
}

fn handle_page_load_decorations(
    window_label: &str,
    event: PageLoadEvent,
    is_macos: bool,
    set_decorations: impl FnOnce(bool) -> tauri::Result<()>,
) -> tauri::Result<bool> {
    if window_label == "main" && !is_macos && event == PageLoadEvent::Started {
        set_decorations(true)?;
        return Ok(true);
    }
    Ok(false)
}

fn handle_enable_custom_titlebar(
    window_label: &str,
    is_macos: bool,
    set_decorations: impl FnOnce(bool) -> tauri::Result<()>,
) -> std::result::Result<bool, String> {
    let strip_decorations = custom_titlebar_handshake_action(window_label, is_macos)?;
    if strip_decorations {
        set_decorations(false).map_err(|error| error.to_string())?;
    }
    Ok(true)
}

fn apply_platform_window_chrome(window: &mut WindowConfig, is_macos: bool) {
    window.decorations = true;
    if is_macos {
        window.title_bar_style = TitleBarStyle::Overlay;
        window.hidden_title = true;
        window.traffic_light_position = Some(ConfigLogicalPosition {
            x: MACOS_TRAFFIC_LIGHT_X,
            y: MACOS_TRAFFIC_LIGHT_Y,
        });
    }
}

#[cfg(any(target_os = "macos", test))]
fn menu_action_for_id(menu_id: &str) -> Option<&'static str> {
    match menu_id {
        "menu-settings" => Some("settings"),
        "menu-new-chat" => Some("new-chat"),
        "menu-toggle-sidebar" => Some("toggle-sidebar"),
        "menu-command-palette" => Some("command-palette"),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn build_macos_menu(app: &tauri::App) -> tauri::Result<Menu<tauri::Wry>> {
    let about = AboutMetadataBuilder::new()
        .name(Some("Hitch"))
        .version(Some(env!("CARGO_PKG_VERSION")))
        .copyright(Some("Copyright (c) 2026 Nian"))
        .build();
    let settings = MenuItemBuilder::with_id("menu-settings", "设置…")
        .accelerator("Cmd+,")
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, "Hitch")
        .about_with_text("关于 Hitch", Some(about))
        .separator()
        .item(&settings)
        .separator()
        .services()
        .separator()
        .hide_with_text("隐藏 Hitch")
        .hide_others_with_text("隐藏其他")
        .show_all_with_text("显示全部")
        .separator()
        .quit_with_text("退出 Hitch")
        .build()?;

    let new_chat = MenuItemBuilder::with_id("menu-new-chat", "新建对话")
        .accelerator("Cmd+N")
        .build(app)?;
    let file_menu = SubmenuBuilder::new(app, "文件")
        .item(&new_chat)
        .separator()
        .close_window_with_text("关闭窗口")
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("复制")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;

    let toggle_sidebar = MenuItemBuilder::with_id("menu-toggle-sidebar", "切换侧栏")
        .accelerator("Cmd+B")
        .build(app)?;
    let command_palette = MenuItemBuilder::with_id("menu-command-palette", "命令面板")
        .accelerator("Cmd+K")
        .build(app)?;
    let view_menu = SubmenuBuilder::new(app, "视图")
        .item(&toggle_sidebar)
        .item(&command_palette)
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .separator()
        .fullscreen_with_text("切换全屏")
        .build()?;

    MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
        .build()
}

#[tauri::command]
fn notify_inbox(app: AppHandle, title: String, body: String) -> std::result::Result<(), String> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_daemon_status(app: AppHandle) -> DaemonStatusSnapshot {
    app.state::<Daemon>().status().await
}

#[tauri::command]
fn enable_custom_titlebar(window: WebviewWindow) -> std::result::Result<bool, String> {
    handle_enable_custom_titlebar(window.label(), cfg!(target_os = "macos"), |decorated| {
        window.set_decorations(decorated)
    })
}

fn show(window: &WebviewWindow) -> tauri::Result<()> {
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

fn build_main_window(app: &AppHandle, show_immediately: bool) -> Result<WebviewWindow> {
    let url = app.config().build.dev_url.as_ref().expect("daemon URL");
    let origin = url.origin();
    let first_load = AtomicBool::new(!show_immediately);
    let init_script = desktop_chrome_init_script(desktop_chrome_platform(std::env::consts::OS));
    let builder = WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
        .initialization_script(&init_script);
    #[cfg(target_os = "macos")]
    let builder = builder
        .decorations(true)
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(
            MACOS_TRAFFIC_LIGHT_X,
            MACOS_TRAFFIC_LIGHT_Y,
        ));
    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(true);
    let window = builder
        .on_navigation(move |target| target.origin() == origin)
        .on_page_load(move |window, page| {
            log_failure(
                "restore decorations",
                handle_page_load_decorations(
                    window.label(),
                    page.event(),
                    cfg!(target_os = "macos"),
                    |decorated| window.set_decorations(decorated),
                )
                .map(|_| ()),
            );
            if page.event() == PageLoadEvent::Finished && first_load.swap(false, Ordering::Relaxed)
            {
                log_failure("show Hitch", show(&window));
            }
        })
        .build()?;
    if show_immediately {
        show(&window)?;
    }
    Ok(window)
}

fn show_main_window(app: &AppHandle) -> Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        show(&window)?;
        return Ok(());
    }
    let _ = build_main_window(app, true)?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn handle_macos_reopen(app: &AppHandle, has_visible_windows: bool) {
    let (exists, visible, minimized) = match app.get_webview_window("main") {
        Some(window) => (
            true,
            window.is_visible().unwrap_or(false),
            window.is_minimized().unwrap_or(false),
        ),
        None => (false, false, false),
    };
    match macos_reopen_action(has_visible_windows, exists, visible, minimized) {
        MainWindowRestoreAction::Noop => {}
        MainWindowRestoreAction::ShowExisting | MainWindowRestoreAction::RebuildAndShow => {
            log_failure("reopen Hitch", show_main_window(app));
        }
    }
}

fn log_failure(action: &str, result: std::result::Result<(), impl std::fmt::Display>) {
    if let Err(error) = result {
        eprintln!("{action}: {error}");
    }
}

fn should_restore_on_tray_event(event: &TrayIconEvent) -> bool {
    matches!(
        event,
        TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        }
    )
}

fn tray(app: &tauri::App) -> tauri::Result<()> {
    let menu = MenuBuilder::new(app)
        .text("toggle", "显示 / 隐藏主窗口")
        .text("status", "查看守护状态")
        .text("check_update", "检查更新")
        .separator()
        .text("quit", "退出 Hitch")
        .build()?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().expect("Hitch icon").clone())
        .tooltip("Hitch")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if should_restore_on_tray_event(&event) {
                log_failure("show Hitch", show_main_window(tray.app_handle()));
            }
        })
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "toggle" => {
                if let Some(window) = app.get_webview_window("main") {
                    let hide = window
                        .is_visible()
                        .and_then(|visible| Ok(visible && !window.is_minimized()?))
                        .unwrap_or(false);
                    if hide {
                        log_failure("hide Hitch", window.hide());
                    } else {
                        log_failure("show Hitch", show_main_window(app));
                    }
                } else {
                    log_failure("show Hitch", show_main_window(app));
                }
            }
            "status" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let daemon = app.state::<Daemon>();
                    let health = if daemon.status().await.healthy {
                        "正常"
                    } else {
                        "异常"
                    };
                    let body = format!("{} · {health}", daemon.address);
                    log_failure(
                        "daemon status",
                        notify_inbox(app, "Hitch 守护状态".into(), body),
                    );
                });
            }
            "check_update" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let body = match updater::check_for_update(app.clone()).await {
                        Ok(snap) if !snap.configured => {
                            format!("当前版本 v{}（本地未启用自动更新通道）", snap.current_version)
                        }
                        Ok(snap) if snap.available => {
                            format!(
                                "发现新版本 v{}（当前 v{}），可覆盖升级",
                                snap.version.as_deref().unwrap_or("unknown"),
                                snap.current_version
                            )
                        }
                        Ok(snap) => format!("当前已是最新版本 v{}", snap.current_version),
                        Err(error) => format!("检查更新失败：{error}"),
                    };
                    log_failure(
                        "check update",
                        notify_inbox(app, "Hitch 更新检查".into(), body),
                    );
                });
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn setup(app: &mut tauri::App) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        app.set_menu(build_macos_menu(app)?)?;
        app.on_menu_event(|app, event| {
            let Some(action) = menu_action_for_id(event.id().as_ref()) else {
                return;
            };
            log_failure("show Hitch", show_main_window(app));
            if let Some(window) = app.get_webview_window("main") {
                log_failure("emit menu action", window.emit(MENU_ACTION_EVENT, action));
            }
        });
    }

    let _window = build_main_window(app.handle(), false)?;
    tray(app)?;
    let app_handle = app.handle().clone();
    let shortcut = app.global_shortcut().on_shortcut(WAKE, move |_, _, event| {
        if event.state == ShortcutState::Pressed {
            log_failure("show Hitch", show_main_window(&app_handle));
        }
    });
    log_failure(WAKE, shortcut);
    Ok(())
}

fn desktop_context(address: std::net::SocketAddr) -> Result<tauri::Context<tauri::Wry>> {
    if !address.ip().is_loopback() {
        return Err("desktop IPC requires a loopback address".into());
    }
    let url = tauri::Url::parse(&format!("http://{address}/"))?;
    let mut context = tauri::generate_context!();
    // Tauri uses devUrl or frontendDist to identify the local IPC origin.
    let config = context.config_mut();
    config.build.dev_url = Some(url.clone());
    config.build.frontend_dist = Some(FrontendDist::Url(url.clone()));
    config.app.windows[0].url = WebviewUrl::External(url);
    apply_platform_window_chrome(&mut config.app.windows[0], cfg!(target_os = "macos"));
    Ok(context)
}

pub fn run() -> Result<()> {
    let daemon = Daemon::configured()?;
    let mut child = tauri::async_runtime::block_on(daemon.ensure())?;
    let context = desktop_context(daemon.address)?;
    let app = tauri::Builder::default()
        .manage(daemon)
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            notify_inbox,
            get_daemon_status,
            enable_custom_titlebar,
            updater::check_for_update,
            updater::install_update
        ])
        .setup(setup)
        .on_window_event(|window, event| {
            if let ("main", WindowEvent::CloseRequested { api, .. }) = (window.label(), event) {
                api.prevent_close();
                log_failure("hide Hitch", window.hide());
            }
        })
        .build(context)?;
    let exit_code = app.run_return(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } = event
        {
            handle_macos_reopen(app_handle, has_visible_windows);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app_handle, event);
    });
    if let Some(child) = &mut child {
        tauri::async_runtime::block_on(child.terminate())?;
    }
    std::process::exit(exit_code)
}

#[cfg(test)]
mod tests;
