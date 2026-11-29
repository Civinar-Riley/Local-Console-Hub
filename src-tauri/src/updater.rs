//! Signed release updates. The backend keeps the checked release and verified
//! download together; installing never trusts a URL or version from the window.

use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::session::core::SessionCore;

const UPDATE_ENDPOINT: &str =
    "https://github.com/Civinar-Riley/Local-Console-Hub/releases/latest/download/latest.json";

#[derive(Default)]
pub(crate) struct UpdateState(tauri::async_runtime::Mutex<PendingUpdate>);

#[derive(Default)]
struct PendingUpdate {
    release: Option<Update>,
    bytes: Option<Vec<u8>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateInfo {
    current_version: String,
    version: String,
    notes: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadProgress {
    downloaded: u64,
    total: Option<u64>,
}

fn public_key() -> Result<&'static str, String> {
    option_env!("LCH_UPDATER_PUBLIC_KEY")
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .ok_or_else(|| {
            "此构建尚未配置应用内更新。请从项目发布页下载新版安装包进行覆盖升级。".to_owned()
        })
}

#[tauri::command]
pub(crate) async fn check_for_update(
    app: AppHandle,
    state: State<'_, UpdateState>,
) -> Result<Option<UpdateInfo>, String> {
    let key = public_key()?;
    let mut pending = state
        .0
        .try_lock()
        .map_err(|_| "已有更新操作正在进行，请稍候。".to_owned())?;
    // A failed recheck must not leave a previous release installable.
    *pending = PendingUpdate::default();
    let endpoint = UPDATE_ENDPOINT
        .parse()
        .map_err(|error| format!("更新地址无效：{error}"))?;
    let updater = app
        .updater_builder()
        .pubkey(key)
        .endpoints(vec![endpoint])
        .map_err(|error| format!("无法配置更新：{error}"))?
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|error| format!("无法初始化更新：{error}"))?;
    let release = updater
        .check()
        .await
        .map_err(|error| format!("检查更新失败，请检查网络后重试：{error}"))?;
    let info = release.as_ref().map(|release| UpdateInfo {
        current_version: release.current_version.clone(),
        version: release.version.clone(),
        notes: release.body.clone(),
    });
    pending.release = release;
    Ok(info)
}

#[tauri::command]
pub(crate) async fn download_update(
    state: State<'_, UpdateState>,
    on_progress: Channel<DownloadProgress>,
) -> Result<(), String> {
    let mut pending = state
        .0
        .try_lock()
        .map_err(|_| "已有更新操作正在进行，请稍候。".to_owned())?;
    let release = pending
        .release
        .clone()
        .ok_or_else(|| "请先检查更新。".to_owned())?;
    pending.bytes = None;
    let mut downloaded = 0_u64;
    // The plugin verifies the signature before returning the bytes.
    let bytes = release
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                let _ = on_progress.send(DownloadProgress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(|error| format!("下载或验证更新失败，可重试下载：{error}"))?;
    pending.bytes = Some(bytes);
    Ok(())
}

#[tauri::command]
pub(crate) async fn install_update(
    app: AppHandle,
    state: State<'_, UpdateState>,
) -> Result<(), String> {
    let pending = state
        .0
        .try_lock()
        .map_err(|_| "已有更新操作正在进行，请稍候。".to_owned())?;
    let release = pending
        .release
        .clone()
        .ok_or_else(|| "请先检查更新。".to_owned())?;
    let bytes = pending
        .bytes
        .as_ref()
        .ok_or_else(|| "请先下载更新。".to_owned())?;
    // Session cleanup can wait for child processes. It must not block the UI's
    // event loop or start an installer when a managed run could not stop.
    let core = app.state::<SessionCore>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || crate::tray::prepare_for_update(&core))
        .await
        .map_err(|error| format!("停止会话失败，更新尚未安装：{error}"))??;
    release
        .install(bytes)
        .map_err(|error| format!("启动更新安装失败，可重试安装：{error}"))
}
