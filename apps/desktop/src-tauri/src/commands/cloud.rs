//! Cloud transfer commands: sign in to the user's own Google Drive, OneDrive or
//! Dropbox and move `.ltpkg` / `.ltset` packages and `.lttemplate`
//! files in and out of it.
//!
//! LibreTracks stores nothing and hosts nothing. The files land in an account
//! the user owns, under a folder of the app's own with `Songs/`, `Sessions/` and
//! `Templates/` inside, reached with a token that never leaves this device. See
//! [`libretracks_cloud`] for the shape of all that.
//!
//! Every command but the status takes the provider's key (`google-drive`,
//! `onedrive`, `dropbox`). Several accounts can be connected at once, one per
//! provider, and each export or import says which one it is for.
//!
//! # These are explicit transfers, not sync
//!
//! Nothing here runs in the background and nothing reconciles. The user presses
//! upload or download and knows exactly what happened, which is why there are
//! no conflicts to resolve.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use libretracks_cloud::token::{TokenManager, TokenStore};
use libretracks_cloud::{CloudError, CloudProvider, CloudStorage, RemoteFolder};

const TRANSFER_PROGRESS_EVENT: &str = "cloud:transfer-progress";

/// Exactly one foreground cloud transfer is allowed. The command that owns the
/// token drops it on every success/error path; the cancel command only flips
/// the token and never has to own or abort another async task directly.
static ACTIVE_TRANSFER: OnceLock<Mutex<Option<Arc<AtomicBool>>>> = OnceLock::new();

fn active_transfer() -> &'static Mutex<Option<Arc<AtomicBool>>> {
    ACTIVE_TRANSFER.get_or_init(|| Mutex::new(None))
}

struct TransferGuard {
    cancelled: Arc<AtomicBool>,
}

impl TransferGuard {
    fn begin() -> Result<Self, String> {
        let mut active = active_transfer()
            .lock()
            .map_err(|_| "cloud transfer state is unavailable".to_string())?;
        if active.is_some() {
            return Err("another cloud transfer is already running".to_string());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        *active = Some(Arc::clone(&cancelled));
        Ok(Self { cancelled })
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

impl Drop for TransferGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = active_transfer().lock() {
            if active
                .as_ref()
                .is_some_and(|token| Arc::ptr_eq(token, &self.cancelled))
            {
                *active = None;
            }
        }
    }
}

/// How long a sign-in may sit waiting for the browser.
///
/// Someone who closes the consent tab never comes back, and without a bound the
/// loopback listener would hold a task and a port for the life of the process.
pub(crate) const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);

// ── DTOs ─────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudStatus {
    /// Stable key the other commands take: `google-drive`, `onedrive`, `dropbox`.
    pub provider: String,
    /// Product name, for display.
    pub name: String,
    /// Whether this build can talk to the provider at all.
    ///
    /// Separate from `connected` on purpose: a build without the OAuth client
    /// secret or id completes the whole consent screen and only then fails, so
    /// the UI must be able to hide or disable the provider up front rather
    /// than walking the user into that.
    pub configured: bool,
    pub connected: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudQuota {
    pub used_bytes: u64,
    /// `None` on an account with no ceiling.
    pub limit_bytes: Option<u64>,
    pub free_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudFile {
    pub id: String,
    pub name: String,
    pub size_bytes: u64,
    pub modified: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TransferProgress {
    done_bytes: u64,
    total_bytes: u64,
    percent: u8,
    emitted_at_unix_ms: u128,
}

// ── Plumbing ─────────────────────────────────────────────────────────────────

fn describe(error: CloudError) -> String {
    error.to_string()
}

fn provider_from(key: &str) -> Result<CloudProvider, String> {
    if key == SYNOLOGY_KEY {
        // El NAS no entra con el navegador: dirección, usuario y contraseña en
        // el panel de la nube (y solo en la versión personal).
        return Err(if personal_build() {
            "Synology no está conectado: conéctalo en el panel de la nube con la dirección del NAS, el usuario y la contraseña".to_string()
        } else {
            "Synology no está disponible en esta versión".to_string()
        });
    }
    CloudProvider::from_key(key).ok_or_else(|| format!("unknown cloud provider: {key}"))
}

/// The credential store for this platform.
///
/// Three different mechanisms behind one trait, because no single crate covers
/// them: `keyring` reaches Credential Manager, Keychain and Secret Service on
/// desktop but has no mobile backend at all, so Android goes through
/// `AndroidKeyStore` over JNI and iOS through its own Keychain.
///
/// A refresh token is standing authorisation to reach part of a real person's
/// cloud storage until they revoke it, which is why none of these is "a file
/// in app storage".
///
/// One entry per provider, named by its key, so disconnecting one account
/// never touches another's credentials.
fn token_store(app: &AppHandle, provider: CloudProvider) -> Result<Box<dyn TokenStore>, String> {
    token_store_for_key(app, provider.key())
}

/// The credential store entry `key` ("google-drive", "planning-center"), on
/// whatever store this platform has. Also used by the Planning Center account
/// (`commands::pco`), which is not a cloud provider but signs in the same way.
pub(crate) fn token_store_for_key(
    app: &AppHandle,
    key: &'static str,
) -> Result<Box<dyn TokenStore>, String> {
    // Only the iOS branch needs it; the others reach their store without one.
    let _ = app;
    #[cfg(target_os = "android")]
    {
        Ok(Box::new(
            crate::platform::android_token_store::AndroidTokenStore::new(key),
        ))
    }
    #[cfg(target_os = "ios")]
    {
        Ok(Box::new(crate::platform::ios_token_store::IosTokenStore::new(
            app.clone(),
            key,
        )))
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        Ok(Box::new(
            libretracks_cloud::keychain::KeychainTokenStore::new(key).map_err(describe)?,
        ))
    }
}

fn token_manager(app: &AppHandle, provider: CloudProvider) -> Result<TokenManager, String> {
    TokenManager::new(provider.oauth(), token_store(app, provider)?).map_err(describe)
}

/// Synology (WebDAV): solo en la versión personal (feature `personal` al compilar;
/// la que se comparte no la lleva). Dirección, usuario y contraseña del NAS en el
/// llavero del sistema.
pub(crate) const SYNOLOGY_KEY: &str = "synology";

pub(crate) fn personal_build() -> bool {
    cfg!(all(feature = "personal", not(any(target_os = "android", target_os = "ios"))))
}

/// La cuenta del NAS guardada (va en el campo del token largo del llavero, como JSON).
fn synology_account(app: &AppHandle) -> Result<Option<libretracks_cloud::webdav::WebdavAccount>, String> {
    let stored = token_store_for_key(app, SYNOLOGY_KEY)?.load().map_err(describe)?;
    Ok(stored.and_then(|token| serde_json::from_str(&token.refresh_token).ok()))
}

fn storage(app: &AppHandle, provider: &str) -> Result<Box<dyn CloudStorage>, String> {
    if provider == SYNOLOGY_KEY && personal_build() {
        let account = synology_account(app)?.ok_or_else(|| describe(CloudError::NotConnected))?;
        return Ok(Box::new(libretracks_cloud::webdav::WebdavClient::new(account).map_err(describe)?));
    }
    let provider = provider_from(provider)?;
    let manager = token_manager(app, provider)?;
    provider.storage(Box::new(manager)).map_err(describe)
}

fn folder_from(name: &str) -> Result<RemoteFolder, String> {
    match name {
        "songs" => Ok(RemoteFolder::Songs),
        "sessions" => Ok(RemoteFolder::Sessions),
        "templates" => Ok(RemoteFolder::Templates),
        other => Err(format!("unknown cloud folder: {other}")),
    }
}

fn emit_progress(app: &AppHandle, done: u64, total: u64) {
    let percent = if total == 0 {
        0
    } else {
        ((done.min(total) * 100) / total) as u8
    };
    let payload = TransferProgress {
        done_bytes: done,
        total_bytes: total,
        percent,
        emitted_at_unix_ms: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
    };
    if let Err(error) = app.emit(TRANSFER_PROGRESS_EVENT, payload) {
        eprintln!("[libretracks-cloud] failed to emit transfer progress: {error}");
    }
}

// ── Commands ─────────────────────────────────────────────────────────────────

/// Scratch directory for packages on their way to or from the cloud.
///
/// An upload has to be written somewhere before it can be sent, and a download
/// has to land somewhere before it can be imported. Neither is a file the user
/// ever sees or keeps, so neither is worth a location prompt in a flow they
/// experience as one step.
///
/// # Why the app cache dir and not the OS temp dir
///
/// Because on Android there is no OS temp dir to speak of: `/tmp` does not
/// exist and the root filesystem is read-only, so `temp_dir()` resolves to a
/// path the app cannot create — which is exactly how this failed on a real
/// device with `could not create the staging directory: Permission denied`.
/// The per-app cache directory is writable on every platform, and on Android
/// the system may reclaim it under pressure, which is the right behaviour for
/// files nobody keeps.
#[tauri::command]
pub async fn cloud_staging_dir(app: AppHandle) -> Result<String, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("no cache directory available: {e}"))?
        .join("cloud-staging");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("could not create the staging directory: {e}"))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// Delete a staged package once its transfer is done.
///
/// These are whole `.ltset` packages — gigabytes, on devices that have little
/// room. Leaving them to whatever eventually clears the cache is not good
/// enough, so each flow drops its own file as soon as it is finished with it.
///
/// Refuses anything outside the staging directory: the path comes back from the
/// frontend, and a delete command that takes an arbitrary path is not something
/// to leave lying around.
#[tauri::command]
pub async fn cloud_discard_staged(app: AppHandle, path: String) -> Result<(), String> {
    let staging = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("no cache directory available: {e}"))?
        .join("cloud-staging");
    let target = PathBuf::from(&path);

    if !target.starts_with(&staging) {
        return Err("refusing to delete a file outside the staging directory".to_string());
    }
    match std::fs::remove_file(&target) {
        Ok(()) => Ok(()),
        // Already gone is the desired end state.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("could not delete the staged package: {e}")),
    }
}

/// Where the user's own Google OAuth client is kept on this device.
const GOOGLE_CLIENT_FILE: &str = "google-oauth-client.json";

#[derive(serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StoredGoogleClient {
    client_id: String,
    client_secret: String,
    /// `device` («TVs y dispositivos», works on every platform) or `desktop`
    /// («App de escritorio», loopback). Files saved before this existed were
    /// desktop clients.
    #[serde(default)]
    kind: Option<String>,
}

fn own_client_kind(kind: Option<&str>) -> libretracks_cloud::google::client_config::OwnClientKind {
    use libretracks_cloud::google::client_config::OwnClientKind;
    match kind {
        Some("device") => OwnClientKind::Device,
        _ => OwnClientKind::Desktop,
    }
}

fn google_client_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join(GOOGLE_CLIENT_FILE))
        .map_err(|e| format!("no config directory: {e}"))
}

/// Install the Google client saved by an earlier run, if any. Called once at
/// start-up.
pub fn load_google_client(app: &AppHandle) {
    let Ok(path) = google_client_path(app) else {
        return;
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    if let Ok(stored) = serde_json::from_str::<StoredGoogleClient>(&raw) {
        let kind = own_client_kind(stored.kind.as_deref());
        libretracks_cloud::google::client_config::set_own_client(Some((
            stored.client_id,
            stored.client_secret,
            kind,
        )));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleClientInfo {
    /// The user's own client id, when one is saved.
    custom_client_id: Option<String>,
    /// `device` or `desktop`, when a client of the user's own is saved.
    custom_client_kind: Option<String>,
    /// Whether Google Drive can sign in at all (own client or the build's).
    configured: bool,
    /// Whether sign-in shows a code to approve at google.com/device.
    device_flow: bool,
    /// Whether this is a phone or tablet build (only device clients work).
    mobile: bool,
}

#[tauri::command]
pub async fn cloud_google_client_get() -> Result<GoogleClientInfo, String> {
    use libretracks_cloud::google::client_config::{self, OwnClientKind};
    let own = client_config::own_client_info();
    Ok(GoogleClientInfo {
        custom_client_id: own.as_ref().map(|(id, _)| id.clone()),
        custom_client_kind: own.map(|(_, kind)| {
            match kind {
                OwnClientKind::Device => "device",
                OwnClientKind::Desktop => "desktop",
            }
            .to_string()
        }),
        configured: CloudProvider::GoogleDrive.is_configured(),
        device_flow: client_config::uses_device_flow(),
        mobile: cfg!(any(target_os = "android", target_os = "ios")),
    })
}

/// Save (or, with empty values, remove) the user's own Google OAuth client.
///
/// A token issued to one client cannot be refreshed by another, so the Drive
/// account is signed out whenever the client changes.
#[tauri::command]
pub async fn cloud_google_client_set(
    app: AppHandle,
    client_id: String,
    client_secret: String,
    kind: Option<String>,
) -> Result<GoogleClientInfo, String> {
    let kind = if cfg!(any(target_os = "android", target_os = "ios")) {
        "device".to_string()
    } else {
        kind.unwrap_or_else(|| "device".to_string())
    };
    let client_id = client_id.trim().to_string();
    let client_secret = client_secret.trim().to_string();
    let path = google_client_path(&app)?;
    if client_id.is_empty() || client_secret.is_empty() {
        let _ = std::fs::remove_file(&path);
        libretracks_cloud::google::client_config::set_own_client(None);
    } else {
        if !client_id.ends_with(".apps.googleusercontent.com") {
            return Err(
                "el ID de cliente debe terminar en .apps.googleusercontent.com".to_string(),
            );
        }
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let stored = StoredGoogleClient {
            client_id: client_id.clone(),
            client_secret: client_secret.clone(),
            kind: Some(kind.clone()),
        };
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&stored).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("could not save the Google client: {e}"))?;
        libretracks_cloud::google::client_config::set_own_client(Some((
            client_id,
            client_secret,
            own_client_kind(Some(&kind)),
        )));
    }
    let provider = CloudProvider::GoogleDrive;
    provider.forget_cached_state().await;
    if let Ok(manager) = token_manager(&app, provider) {
        let _ = manager.disconnect();
    }
    cloud_google_client_get().await
}

/// Shown while a device sign-in waits: the code to type and where.
const DEVICE_CODE_EVENT: &str = "cloud:device-code";

/// Set by «Cancelar» while a device sign-in is waiting.
static DEVICE_SIGN_IN_CANCELLED: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceCodePayload {
    user_code: String,
    verification_url: String,
}

/// Whether this sign-in goes through the on-screen code instead of a redirect.
fn wants_device_flow(provider: CloudProvider) -> bool {
    provider == CloudProvider::GoogleDrive
        && libretracks_cloud::google::client_config::uses_device_flow()
}

/// Google sign-in with a code approved at google.com/device. Same on every
/// platform, so a project exported on the computer opens on the phone.
async fn connect_with_device_code(app: &AppHandle, provider: CloudProvider) -> Result<(), String> {
    use libretracks_cloud::google::device;
    use tauri_plugin_opener::OpenerExt;

    DEVICE_SIGN_IN_CANCELLED.store(false, Ordering::Release);
    let code = device::start().await.map_err(describe)?;
    let _ = app.emit(
        DEVICE_CODE_EVENT,
        Some(DeviceCodePayload {
            user_code: code.user_code.clone(),
            verification_url: code.verification_url.clone(),
        }),
    );
    let _ = app.opener().open_url(code.verification_url.clone(), None::<&str>);
    let result = device::wait_for_approval(&code, || {
        DEVICE_SIGN_IN_CANCELLED.load(Ordering::Acquire)
    })
    .await;
    let _ = app.emit(DEVICE_CODE_EVENT, None::<DeviceCodePayload>);
    let token = result.map_err(describe)?;
    token_manager(app, provider)?
        .adopt(&token)
        .map_err(describe)
}

/// Stop waiting for a device sign-in.
#[tauri::command]
pub async fn cloud_cancel_sign_in() -> Result<(), String> {
    DEVICE_SIGN_IN_CANCELLED.store(true, Ordering::Release);
    Ok(())
}

/// Every provider this app knows, in display order, with its state.
///
/// Unconfigured ones are included rather than filtered out so the frontend can
/// decide how to present them; it hides them today.
#[tauri::command]
pub async fn cloud_status(app: AppHandle) -> Result<Vec<CloudStatus>, String> {
    let mut list: Vec<CloudStatus> = CloudProvider::ALL
        .into_iter()
        .map(|provider| {
            let configured = provider.is_configured();
            let connected = configured
                && token_manager(&app, provider)
                    .map(|manager| manager.is_connected())
                    .unwrap_or(false);
            CloudStatus {
                provider: provider.key().to_string(),
                name: provider.display_name().to_string(),
                configured,
                connected,
            }
        })
        .collect();
    if personal_build() {
        list.push(CloudStatus {
            provider: SYNOLOGY_KEY.to_string(),
            name: "Synology".to_string(),
            configured: true,
            connected: synology_account(&app).ok().flatten().is_some(),
        });
    }
    Ok(list)
}

/// Conectar el NAS (Synology u otro WebDAV): se prueba la dirección, el usuario y
/// la contraseña antes de guardarlos. Solo en la versión personal.
#[tauri::command]
pub async fn cloud_webdav_connect(
    app: AppHandle,
    url: String,
    user: String,
    password: String,
) -> Result<(), String> {
    if !personal_build() {
        return Err("Synology no está disponible en esta versión".to_string());
    }
    let account = libretracks_cloud::webdav::WebdavAccount { url, user, password }
        .normalized()
        .map_err(describe)?;
    let client = libretracks_cloud::webdav::WebdavClient::new(account.clone()).map_err(describe)?;
    client.verify().await.map_err(|error| match error {
        CloudError::NotConnected => "el NAS no aceptó el usuario o la contraseña".to_string(),
        other => describe(other),
    })?;
    let json = serde_json::to_string(&account).map_err(|e| e.to_string())?;
    token_store_for_key(&app, SYNOLOGY_KEY)?
        .save(&libretracks_cloud::token::StoredToken {
            refresh_token: json,
            access_token: String::new(),
            expires_at_unix: u64::MAX,
        })
        .map_err(describe)
}

/// Run the sign-in: open the system browser, catch the redirect, store the
/// token in the OS credential store.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
pub async fn cloud_connect(app: AppHandle, provider: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    use libretracks_cloud::token::exchange_code;

    let provider = provider_from(&provider)?;
    // Checked before anything is opened. Failing here shows a plain "cloud not
    // configured in this build"; failing after the consent screen shows an
    // opaque OAuth error to someone who already granted access.
    if !provider.is_configured() {
        return Err(format!(
            "this build has no {} OAuth credentials configured",
            provider.display_name()
        ));
    }

    if wants_device_flow(provider) {
        return connect_with_device_code(&app, provider).await;
    }

    let oauth = provider.oauth();
    let listener = provider.bind_loopback().await.map_err(describe)?;
    let session = provider
        .begin_sign_in(listener.port())
        .map_err(|e| e.to_string())?;

    app.opener()
        .open_url(oauth.authorization_url(&session), None::<&str>)
        .map_err(|e| format!("could not open the browser: {e}"))?;

    let params = tokio::time::timeout(SIGN_IN_TIMEOUT, listener.wait_for_redirect())
        .await
        .map_err(|_| "the sign-in timed out".to_string())?
        .map_err(describe)?;

    // Never skip. Anything running on this machine can reach the loopback
    // socket; only the flow that started this sign-in knows the state value.
    session
        .verify_state(&params.state)
        .map_err(|e| e.to_string())?;

    let token = exchange_code(oauth.as_ref(), &session, &params.code)
        .await
        .map_err(describe)?;

    token_manager(&app, provider)?
        .adopt(&token)
        .map_err(describe)
}

/// Where a sign-in in progress is waiting for its redirect.
///
/// The deep-link handler is registered ONCE at start-up rather than per
/// attempt: `on_open_url` has no way to unregister, so installing one each time
/// someone pressed Connect would pile up handlers for the life of the process.
/// A sign-in drops its sender here, the single handler finds it, and anything
/// arriving with no sign-in in flight is discarded.
#[cfg(any(target_os = "android", target_os = "ios"))]
static PENDING_REDIRECT: std::sync::OnceLock<
    std::sync::Mutex<Option<tokio::sync::oneshot::Sender<String>>>,
> = std::sync::OnceLock::new();

#[cfg(any(target_os = "android", target_os = "ios"))]
pub(crate) fn pending_redirect() -> &'static std::sync::Mutex<Option<tokio::sync::oneshot::Sender<String>>> {
    PENDING_REDIRECT.get_or_init(|| std::sync::Mutex::new(None))
}

/// Route OAuth redirects to whichever sign-in is waiting, and the network
/// session's QR link to `link::join_link`. Call once, at setup.
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn register_deep_link_handler(app: &AppHandle) {
    use tauri_plugin_deep_link::DeepLinkExt;

    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        let Some(url) = event.urls().first().map(|url| url.to_string()) else {
            return;
        };
        // The network session's QR shares this one handler (it cannot be
        // registered twice); it is not a redirect and must not consume one.
        if crate::link::join_link::offer(&handle, &url) {
            return;
        }
        // Taken, not cloned: a redirect is consumed once. A second link arriving
        // with nothing waiting is dropped, which is what should happen to a
        // stale one the system replays after the app was killed.
        if let Some(sender) = pending_redirect().lock().ok().and_then(|mut slot| slot.take()) {
            let _ = sender.send(url);
        }
    });
}

/// Mobile signs in through a deep link rather than a loopback socket, which
/// Google deprecated for the Android and iOS client types.
///
/// The browser is the SYSTEM browser, opened through the opener plugin. Google
/// rejects an embedded WebView outright with `disallowed_useragent`, so this is
/// not a stylistic choice.
#[cfg(any(target_os = "android", target_os = "ios"))]
#[tauri::command]
pub async fn cloud_connect(app: AppHandle, provider: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    use libretracks_cloud::redirect::parse_redirect_str;
    use libretracks_cloud::token::exchange_code;

    let provider = provider_from(&provider)?;
    if !provider.is_configured() {
        return Err(format!(
            "this build has no {} OAuth credentials configured",
            provider.display_name()
        ));
    }
    if wants_device_flow(provider) {
        return connect_with_device_code(&app, provider).await;
    }
    let oauth = provider.oauth();
    // Port is ignored on mobile: the redirect is a private URI scheme, not a
    // socket. Passing 0 keeps one signature for every platform.
    let session = provider.begin_sign_in(0).map_err(|e| e.to_string())?;

    let (sender, receiver) = tokio::sync::oneshot::channel();
    {
        let mut slot = pending_redirect()
            .lock()
            .map_err(|_| "the deep link slot is poisoned".to_string())?;
        // Replaces any abandoned attempt: the old receiver is gone, so its
        // sender would fail anyway, and leaving it would make THIS sign-in the
        // one that never receives anything.
        *slot = Some(sender);
    }

    app.opener()
        .open_url(oauth.authorization_url(&session), None::<&str>)
        .map_err(|e| format!("could not open the browser: {e}"))?;

    let raw = tokio::time::timeout(SIGN_IN_TIMEOUT, receiver)
        .await
        .map_err(|_| "the sign-in timed out".to_string())?
        .map_err(|_| "the sign-in was interrupted".to_string())?;

    let params = parse_redirect_str(&raw).map_err(describe)?;
    // Never skip. Only the flow that started this sign-in knows the state.
    session
        .verify_state(&params.state)
        .map_err(|e| e.to_string())?;

    let token = exchange_code(oauth.as_ref(), &session, &params.code)
        .await
        .map_err(describe)?;

    token_manager(&app, provider)?
        .adopt(&token)
        .map_err(describe)
}

/// Forget one provider's account. The others stay connected.
#[tauri::command]
pub async fn cloud_disconnect(app: AppHandle, provider: String) -> Result<(), String> {
    if provider == SYNOLOGY_KEY {
        return token_store_for_key(&app, SYNOLOGY_KEY)?.clear().map_err(describe);
    }
    let provider = provider_from(&provider)?;
    // Drive's folder ids belong to the account they came from. Keeping them
    // across a sign-out would have the next account writing into ids that are
    // not its own.
    provider.forget_cached_state().await;
    token_manager(&app, provider)?
        .disconnect()
        .map_err(describe)
}

#[tauri::command]
pub async fn cloud_quota(app: AppHandle, provider: String) -> Result<CloudQuota, String> {
    let quota = storage(&app, &provider)?.quota().await.map_err(describe)?;
    Ok(CloudQuota {
        used_bytes: quota.used_bytes,
        limit_bytes: quota.limit_bytes,
        free_bytes: quota.free_bytes(),
    })
}

#[tauri::command]
pub async fn cloud_list(
    app: AppHandle,
    provider: String,
    folder: String,
) -> Result<Vec<CloudFile>, String> {
    let files = storage(&app, &provider)?
        .list(folder_from(&folder)?)
        .await
        .map_err(describe)?;
    Ok(files
        .into_iter()
        .map(|f| CloudFile {
            id: f.id,
            name: f.name,
            size_bytes: f.size_bytes,
            modified: f.modified,
        })
        .collect())
}

/// Upload a local package, routed to `Songs`, `Sessions` or `Templates` by its extension.
#[tauri::command]
pub async fn cloud_upload(
    app: AppHandle,
    provider: String,
    local_path: String,
) -> Result<CloudFile, String> {
    let path = PathBuf::from(&local_path);
    let folder = RemoteFolder::for_path(&path)
        .ok_or_else(|| "only .ltpkg, .ltset and .lttemplate files can be uploaded".to_string())?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "the file has no usable name".to_string())?
        .to_string();

    let transfer = TransferGuard::begin()?;
    let handle = app.clone();
    let uploaded = storage(&app, &provider)?
        .upload(folder, &path, &name, &move |done, total| {
            emit_progress(&handle, done, total)
        }, &move || transfer.is_cancelled())
        .await
        .map_err(describe)?;

    Ok(CloudFile {
        id: uploaded.id,
        name: uploaded.name,
        size_bytes: uploaded.size_bytes,
        modified: uploaded.modified,
    })
}

/// Download a package into `dest_dir`, returning the local path it landed on.
#[tauri::command]
pub async fn cloud_download(
    app: AppHandle,
    provider: String,
    file_id: String,
    file_name: String,
    dest_dir: String,
    size_bytes: Option<u64>,
) -> Result<String, String> {
    let dest = PathBuf::from(dest_dir).join(&file_name);
    // A set is often gigabytes: refuse up front rather than at 90% with the
    // OS's raw "No space left on device". The import that follows checks its
    // own extraction against what is left after this.
    if let Some(size) = size_bytes.filter(|size| *size > 0) {
        libretracks_project::ensure_file_fits_volume(&dest, size)
            .and_then(|()| libretracks_project::ensure_free_space(&dest, size, 64 * 1024 * 1024))
            .map_err(|error| error.to_string())?;
    }
    let transfer = TransferGuard::begin()?;
    let handle = app.clone();
    storage(&app, &provider)?
        .download(&file_id, &dest, &move |done, total| {
            emit_progress(&handle, done, total)
        }, &move || transfer.is_cancelled())
        .await
        .map_err(describe)?;
    Ok(dest.to_string_lossy().into_owned())
}

/// Ask the active upload/download to abort. It is intentionally idempotent so
/// a double-click or a completion racing the click is harmless.
/// `async` keeps even this tiny mutex acquisition off the webview/main thread,
/// matching the invariant enforced for every non-dialog command in this app.
#[tauri::command(async)]
pub fn cloud_cancel_transfer() -> Result<(), String> {
    let active = active_transfer()
        .lock()
        .map_err(|_| "cloud transfer state is unavailable".to_string())?;
    if let Some(cancelled) = active.as_ref() {
        cancelled.store(true, Ordering::Release);
    }
    Ok(())
}

#[tauri::command]
pub async fn cloud_delete(app: AppHandle, provider: String, file_id: String) -> Result<(), String> {
    storage(&app, &provider)?
        .delete(&file_id)
        .await
        .map_err(describe)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_names_from_the_frontend_map_to_the_three_folders() {
        assert_eq!(folder_from("songs").unwrap(), RemoteFolder::Songs);
        assert_eq!(folder_from("sessions").unwrap(), RemoteFolder::Sessions);
        assert_eq!(folder_from("templates").unwrap(), RemoteFolder::Templates);
        assert!(folder_from("plantillas").is_err());
        assert!(folder_from("").is_err());
    }

    #[test]
    fn provider_keys_from_the_frontend_resolve() {
        assert_eq!(provider_from("google-drive").unwrap(), CloudProvider::GoogleDrive);
        assert_eq!(provider_from("onedrive").unwrap(), CloudProvider::OneDrive);
        assert_eq!(provider_from("dropbox").unwrap(), CloudProvider::Dropbox);
        assert!(provider_from("Google Drive").is_err());
    }
}
