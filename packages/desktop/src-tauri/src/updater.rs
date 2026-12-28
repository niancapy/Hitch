use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
pub struct UpdateCheckSnapshot {
    pub configured: bool,
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
}

pub(crate) fn is_updater_configured_value(plugin_config: Option<&serde_json::Value>) -> bool {
    let Some(cfg) = plugin_config.and_then(|v| v.as_object()) else {
        return false;
    };
    let has_pubkey = cfg
        .get("pubkey")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty());
    let has_endpoints = cfg
        .get("endpoints")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| {
            arr.iter()
                .any(|item| item.as_str().is_some_and(|s| !s.trim().is_empty()))
        });
    has_pubkey && has_endpoints
}

pub(crate) fn is_updater_configured(app: &AppHandle) -> bool {
    is_updater_configured_value(app.config().plugins.0.get("updater"))
}

pub(crate) fn unconfigured_snapshot(current_version: &str) -> UpdateCheckSnapshot {
    UpdateCheckSnapshot {
        configured: false,
        available: false,
        current_version: current_version.to_string(),
        version: None,
        notes: None,
        pub_date: None,
    }
}

#[tauri::command]
pub async fn check_for_update(app: AppHandle) -> std::result::Result<UpdateCheckSnapshot, String> {
    let current_version = app.package_info().version.to_string();
    if !is_updater_configured(&app) {
        return Ok(unconfigured_snapshot(&current_version));
    }

    let updater = app.updater().map_err(|error| error.to_string())?;
    match updater.check().await.map_err(|error| error.to_string())? {
        Some(update) => Ok(UpdateCheckSnapshot {
            configured: true,
            available: true,
            current_version,
            version: Some(update.version),
            notes: update.body,
            pub_date: update.date.map(|date| date.to_string()),
        }),
        None => Ok(UpdateCheckSnapshot {
            configured: true,
            available: false,
            current_version,
            version: None,
            notes: None,
            pub_date: None,
        }),
    }
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> std::result::Result<bool, String> {
    if !is_updater_configured(&app) {
        return Err("updater is not configured in this build".into());
    }

    let updater = app.updater().map_err(|error| error.to_string())?;
    let Some(update) = updater.check().await.map_err(|error| error.to_string())? else {
        return Ok(false);
    };

    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|error| error.to_string())?;

    // On Windows NSIS passive mode, download_and_install hands off directly to the
    // installer which overwrites in place and relaunches; on Unix platforms restart explicitly.
    #[cfg(not(target_os = "windows"))]
    app.restart();

    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn updater_configuration_requires_both_pubkey_and_endpoints() {
        assert!(!is_updater_configured_value(None));
        assert!(!is_updater_configured_value(Some(&serde_json::json!({}))));
        assert!(!is_updater_configured_value(Some(&serde_json::json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ=",
            "endpoints": []
        }))));
        assert!(!is_updater_configured_value(Some(&serde_json::json!({
            "pubkey": "   ",
            "endpoints": ["https://github.com/niancapy/Hitch/releases/latest/download/latest.json"]
        }))));
        assert!(is_updater_configured_value(Some(&serde_json::json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ=",
            "endpoints": ["https://github.com/niancapy/Hitch/releases/latest/download/latest.json"]
        }))));
    }

    #[test]
    fn unconfigured_snapshot_reports_current_version_cleanly() {
        let snap = unconfigured_snapshot("2.0.0-alpha.1");
        assert_eq!(
            snap,
            UpdateCheckSnapshot {
                configured: false,
                available: false,
                current_version: "2.0.0-alpha.1".into(),
                version: None,
                notes: None,
                pub_date: None,
            }
        );
    }
}
