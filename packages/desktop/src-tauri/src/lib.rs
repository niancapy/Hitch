mod daemon;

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
use tauri::menu::MenuBuilder;
use tauri::tray::TrayIconBuilder;
use tauri::utils::config::FrontendDist;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_notification::NotificationExt;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const WAKE: &str = "CmdOrCtrl+Shift+H";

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

fn show(window: &WebviewWindow) -> tauri::Result<()> {
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

fn log_failure(action: &str, result: std::result::Result<(), impl std::fmt::Display>) {
    if let Err(error) = result {
        eprintln!("{action}: {error}");
    }
}

fn tray(app: &tauri::App, window: WebviewWindow) -> tauri::Result<()> {
    let menu = MenuBuilder::new(app)
        .text("toggle", "显示 / 隐藏主窗口")
        .text("status", "查看守护状态")
        .separator()
        .text("quit", "退出 Hitch")
        .build()?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().expect("Hitch icon").clone())
        .tooltip("Hitch")
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "toggle" => {
                let result = window.is_visible().and_then(|visible| {
                    if visible && !window.is_minimized()? {
                        window.hide()
                    } else {
                        show(&window)
                    }
                });
                log_failure("toggle Hitch", result);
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
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn setup(app: &mut tauri::App) -> Result<()> {
    let url = app.config().build.dev_url.as_ref().expect("daemon URL");
    let origin = url.origin();
    let first_load = AtomicBool::new(true);
    let window = WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
        .on_navigation(move |target| target.origin() == origin)
        .on_page_load(move |window, page| {
            if page.event() == PageLoadEvent::Finished && first_load.swap(false, Ordering::Relaxed)
            {
                log_failure("show Hitch", show(&window));
            }
        })
        .build()?;
    tray(app, window.clone())?;
    let shortcut = app.global_shortcut().on_shortcut(WAKE, move |_, _, event| {
        if event.state == ShortcutState::Pressed {
            log_failure("show Hitch", show(&window));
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
        .invoke_handler(tauri::generate_handler![notify_inbox, get_daemon_status])
        .setup(setup)
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                log_failure("hide Hitch", window.hide());
            }
        })
        .build(context)?;
    let exit_code = app.run_return(|_, _| {});
    if let Some(child) = &mut child {
        tauri::async_runtime::block_on(child.terminate())?;
    }
    std::process::exit(exit_code)
}

#[cfg(test)]
mod tests;
