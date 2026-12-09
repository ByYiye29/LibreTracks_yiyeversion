//! «Descargar de YouTube, TikTok, Instagram…»: baja el audio (o el video) de un
//! enlace de cualquier red que yt-dlp sepa leer, a la mejor calidad que dé, y
//! lo deja como WAV listo para la biblioteca o el separador.
//!
//! Lo hace `yt-dlp` (el programa libre de siempre para esto) con `Deno` como
//! motor de JavaScript, que YouTube exige desde finales de 2025 para dar todos
//! los formatos. Ninguno de los dos viaja en el instalador: se bajan una sola
//! vez, la primera vez que se usa, de sus páginas oficiales en GitHub, a la
//! carpeta de datos de la app.
//!
//! Calidad: se pide el mejor audio que haya (`bestaudio`, prefiriendo AAC en
//! `.m4a`, que es el que la app sabe decodificar) y se descarga SIN
//! recomprimir. Después se pasa a WAV de 24 bits a su frecuencia original: el
//! WAV no añade calidad (YouTube guarda el audio comprimido), pero no pierde
//! nada más y queda listo para editar.

use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use futures_util::StreamExt;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

const PROGRESS_EVENT: &str = "youtube:progress";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeToolsStatus {
    pub ready: bool,
    pub yt_dlp: bool,
    pub deno: bool,
    /// ffmpeg (solo para video: une la imagen y el sonido en un MP4).
    pub ffmpeg: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeProgress {
    /// "tools" (bajando yt-dlp/Deno), "download" o "convert".
    pub stage: String,
    /// 0..100, o -1 si aún no se sabe.
    pub percent: f64,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeDownloadResult {
    /// El archivo final (WAV, o el original si se pidió así).
    pub path: String,
    pub file_name: String,
    pub title: String,
    /// Se convirtió a WAV (si no, es el archivo original de YouTube).
    pub converted: bool,
}

pub(crate) fn emit(app: &AppHandle, stage: &str, percent: f64, detail: impl Into<String>) {
    let _ = app.emit(
        PROGRESS_EVENT,
        YoutubeProgress {
            stage: stage.to_string(),
            percent,
            detail: detail.into(),
        },
    );
}

fn tools_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no data directory available: {e}"))?
        .join("tools");
    fs::create_dir_all(&dir).map_err(|e| format!("could not create the tools directory: {e}"))?;
    Ok(dir)
}

pub(crate) fn staging_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("no cache directory available: {e}"))?
        .join("youtube");
    fs::create_dir_all(&dir).map_err(|e| format!("could not create the download directory: {e}"))?;
    Ok(dir)
}

/// Nombre del ejecutable de yt-dlp y del zip de Deno para este equipo.
pub(crate) fn platform_assets(os: &str, arch: &str) -> Option<(&'static str, &'static str)> {
    match (os, arch) {
        ("macos", "aarch64") => Some(("yt-dlp_macos", "deno-aarch64-apple-darwin.zip")),
        ("macos", _) => Some(("yt-dlp_macos", "deno-x86_64-apple-darwin.zip")),
        ("windows", _) => Some(("yt-dlp.exe", "deno-x86_64-pc-windows-msvc.zip")),
        ("linux", "aarch64") => Some(("yt-dlp_linux_aarch64", "deno-aarch64-unknown-linux-gnu.zip")),
        ("linux", _) => Some(("yt-dlp_linux", "deno-x86_64-unknown-linux-gnu.zip")),
        _ => None,
    }
}

/// ffmpeg para este equipo (binario estático, comprimido con gzip), de
/// github.com/eugeneware/ffmpeg-static. Solo hace falta para descargar video.
pub(crate) fn ffmpeg_asset(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("ffmpeg-darwin-arm64.gz"),
        ("macos", _) => Some("ffmpeg-darwin-x64.gz"),
        ("windows", _) => Some("ffmpeg-win32-x64.gz"),
        ("linux", "aarch64") => Some("ffmpeg-linux-arm64.gz"),
        ("linux", _) => Some("ffmpeg-linux-x64.gz"),
        _ => None,
    }
}

fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

fn yt_dlp_path(dir: &Path) -> PathBuf {
    dir.join(exe("yt-dlp"))
}

fn deno_path(dir: &Path) -> PathBuf {
    dir.join(exe("deno"))
}

fn ffmpeg_path(dir: &Path) -> PathBuf {
    dir.join(exe("ffmpeg"))
}

/// ffmpeg bajado por `youtube_prepare_tools(video)` (lo usan también «Unir video y audio»).
pub(crate) fn ffmpeg_tool(app: &AppHandle) -> Result<PathBuf, String> {
    let path = ffmpeg_path(&tools_dir(app)?);
    if path.is_file() {
        Ok(path)
    } else {
        Err("tools not ready".to_string())
    }
}

#[tauri::command(async)]
pub fn youtube_tools_status(app: AppHandle) -> Result<YoutubeToolsStatus, String> {
    let dir = tools_dir(&app)?;
    let yt_dlp = yt_dlp_path(&dir).is_file();
    let deno = deno_path(&dir).is_file();
    let ffmpeg = ffmpeg_path(&dir).is_file();
    Ok(YoutubeToolsStatus {
        ready: yt_dlp && deno,
        yt_dlp,
        deno,
        ffmpeg,
    })
}

async fn download_to(app: &AppHandle, url: &str, dest: &Path, label: &str) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent(format!("LibreTracks/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("http client build failed: {e}"))?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("could not download {label}: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("could not download {label}: HTTP {}", response.status()));
    }
    let total = response.content_length().unwrap_or(0);
    let part = dest.with_extension("part");
    let mut file = fs::File::create(&part).map_err(|e| format!("could not write {label}: {e}"))?;
    let mut stream = response.bytes_stream();
    let mut done: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("download of {label} interrupted: {e}"))?;
        file.write_all(&chunk)
            .map_err(|e| format!("could not write {label}: {e}"))?;
        done += chunk.len() as u64;
        let percent = if total > 0 { done as f64 * 100.0 / total as f64 } else { -1.0 };
        emit(app, "tools", percent, label);
    }
    drop(file);
    fs::rename(&part, dest).map_err(|e| format!("could not finish {label}: {e}"))
}

/// yt-dlp con más de 3 días: toca renovarlo.
fn is_stale(path: &Path) -> bool {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age > std::time::Duration::from_secs(3 * 24 * 60 * 60))
}

#[cfg(unix)]
fn make_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = fs::metadata(path).map_err(|e| e.to_string())?.permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(path, permissions).map_err(|e| e.to_string())
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> Result<(), String> {
    Ok(())
}

/// Baja yt-dlp y Deno (lo que falte) y, con `video`, también ffmpeg. Una sola
/// vez por equipo.
#[tauri::command]
pub async fn youtube_prepare_tools(app: AppHandle, video: Option<bool>) -> Result<YoutubeToolsStatus, String> {
    let dir = tools_dir(&app)?;
    let (yt_asset, deno_asset) = platform_assets(std::env::consts::OS, std::env::consts::ARCH)
        .ok_or_else(|| "this system is not supported".to_string())?;

    let yt = yt_dlp_path(&dir);
    let yt_url = format!("https://github.com/yt-dlp/yt-dlp/releases/latest/download/{yt_asset}");
    if !yt.is_file() {
        download_to(&app, &yt_url, &yt, "yt-dlp").await?;
        make_executable(&yt)?;
    } else if is_stale(&yt) {
        // TikTok, Instagram y compañía cambian seguido y yt-dlp se pone al día
        // casi cada semana: se renueva cada pocos días. Si no se puede (sin
        // internet a GitHub…), se sigue con el que hay.
        let fresh = dir.join(exe("yt-dlp-new"));
        if download_to(&app, &yt_url, &fresh, "yt-dlp").await.is_ok() && make_executable(&fresh).is_ok() {
            if fs::rename(&fresh, &yt).is_err() {
                let _ = fs::remove_file(&fresh);
            }
        } else {
            let _ = fs::remove_file(&fresh);
        }
    }

    let deno = deno_path(&dir);
    if !deno.is_file() {
        let zip_path = dir.join(deno_asset);
        let url = format!("https://github.com/denoland/deno/releases/latest/download/{deno_asset}");
        download_to(&app, &url, &zip_path, "Deno").await?;
        let file = fs::File::open(&zip_path).map_err(|e| {
            format!("Deno download vanished (an antivirus may have removed it): {e}")
        })?;
        let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("invalid Deno archive: {e}"))?;
        let mut entry = archive
            .by_name(&exe("deno"))
            .map_err(|e| format!("Deno archive without deno: {e}"))?;
        let mut out = fs::File::create(&deno).map_err(|e| format!("could not write Deno: {e}"))?;
        std::io::copy(&mut entry, &mut out).map_err(|e| format!("could not extract Deno: {e}"))?;
        drop(out);
        let _ = fs::remove_file(&zip_path);
        make_executable(&deno)?;
    }

    let ffmpeg = ffmpeg_path(&dir);
    if video.unwrap_or(false) && !ffmpeg.is_file() {
        let asset = ffmpeg_asset(std::env::consts::OS, std::env::consts::ARCH)
            .ok_or_else(|| "video download is not supported on this system".to_string())?;
        let gz_path = dir.join(asset);
        let url = format!("https://github.com/eugeneware/ffmpeg-static/releases/latest/download/{asset}");
        download_to(&app, &url, &gz_path, "ffmpeg").await?;
        let file = fs::File::open(&gz_path)
            .map_err(|e| format!("ffmpeg download vanished (an antivirus may have removed it): {e}"))?;
        let mut decoder = flate2::read::GzDecoder::new(file);
        let part = ffmpeg.with_extension("part");
        let mut out = fs::File::create(&part).map_err(|e| format!("could not write ffmpeg: {e}"))?;
        std::io::copy(&mut decoder, &mut out).map_err(|e| format!("could not extract ffmpeg: {e}"))?;
        drop(out);
        fs::rename(&part, &ffmpeg).map_err(|e| format!("could not finish ffmpeg: {e}"))?;
        let _ = fs::remove_file(&gz_path);
        make_executable(&ffmpeg)?;
    }
    youtube_tools_status(app)
}

/// Un enlace público http(s) de cualquier red que yt-dlp sepa leer (YouTube,
/// TikTok, Instagram, Facebook, X, SoundCloud, Vimeo…). Nada de direcciones
/// locales (localhost, 192.168.…, .local) ni cosas que parezcan opciones.
pub(crate) fn is_media_url(raw: &str) -> bool {
    let raw = raw.trim();
    if raw.len() > 2048 || raw.starts_with('-') {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let host = host.trim_start_matches('[').trim_end_matches(']').trim_end_matches('.');
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            !(ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || ip.is_broadcast())
        }
        Ok(std::net::IpAddr::V6(ip)) => {
            let first = ip.segments()[0];
            !(ip.is_loopback() || ip.is_unspecified() || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80)
        }
        Err(_) => {
            host.contains('.')
                && !host.ends_with(".localhost")
                && !host.ends_with(".local")
                && !host.ends_with(".internal")
                && !host.ends_with(".lan")
        }
    }
}

/// Navegador del que yt-dlp toma la sesión (`--cookies-from-browser`), para
/// redes que piden haber iniciado sesión (Instagram, cuentas privadas…).
pub(crate) fn cookies_browser(raw: Option<&str>) -> Option<&'static str> {
    match raw?.trim().to_ascii_lowercase().as_str() {
        "chrome" => Some("chrome"),
        "chromium" => Some("chromium"),
        "edge" => Some("edge"),
        "firefox" => Some("firefox"),
        "safari" => Some("safari"),
        "brave" => Some("brave"),
        "opera" => Some("opera"),
        "vivaldi" => Some("vivaldi"),
        _ => None,
    }
}

/// La red pidió iniciar sesión (o frenó las descargas sin sesión).
pub(crate) fn needs_login(stderr: &str) -> bool {
    let text = stderr.to_ascii_lowercase();
    ["login required", "log in", "--cookies", "cookies-from-browser", "rate-limit reached", "requested content is not available", "private", "sign in to confirm"]
        .iter()
        .any(|needle| text.contains(needle))
}

/// Porcentaje de una línea de progreso de yt-dlp (`LTPROG  42.3%`).
pub(crate) fn parse_progress(line: &str) -> Option<f64> {
    let rest = line.trim().strip_prefix("LTPROG")?.trim();
    rest.trim_end_matches('%').trim().parse::<f64>().ok()
}

/// Ejecuta yt-dlp con el formato pedido (`format_args`) y devuelve el archivo que
/// dejó (con el título por nombre) y el título. El progreso va por `youtube:progress`.
async fn run_yt_dlp(
    app: &AppHandle,
    url: &str,
    format_args: Vec<String>,
    browser: Option<&str>,
) -> Result<(PathBuf, String), String> {
    if !is_media_url(url) {
        return Err("not a supported link".to_string());
    }
    let browser = cookies_browser(browser);
    let mut first_error: Option<String> = None;
    for attempt in download_attempts(browser) {
        let mut args = format_args.clone();
        if let Some(browser) = attempt.browser {
            args.push("--cookies-from-browser".into());
            args.push(browser.into());
        }
        if attempt.impersonate {
            args.push("--impersonate".into());
            args.push("chrome".into());
        }
        match run_yt_dlp_once(app, url, args).await {
            Ok(done) => return Ok(done),
            Err(error) => {
                let retry = is_retryable(&error);
                // «Este yt-dlp no sabe hacerse pasar por Chrome»: no es el
                // error que hay que enseñar.
                let unhelpful = error.to_ascii_lowercase().contains("impersonat");
                match &first_error {
                    None if !unhelpful => first_error = Some(error.clone()),
                    // Si algún intento dice que hace falta sesión, eso es lo útil.
                    Some(previous) if error.starts_with("login required") && !previous.starts_with("login required") => {
                        first_error = Some(error.clone())
                    }
                    _ => {}
                }
                if !retry {
                    break;
                }
            }
        }
    }
    Err(first_error.unwrap_or_else(|| "yt-dlp failed".to_string()))
}

/// Un intento de descarga: con la sesión del navegador o sin ella, y haciéndose
/// pasar por Chrome o no.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Attempt {
    pub browser: Option<&'static str>,
    pub impersonate: bool,
}

/// Primero normal; si la red lo bloquea (TikTok devuelve 403 a lo que no
/// parece un navegador), otra vez haciéndose pasar por Chrome; y si se usó la
/// sesión de un navegador, una última vez sin ella.
pub(crate) fn download_attempts(browser: Option<&'static str>) -> Vec<Attempt> {
    let mut attempts = vec![
        Attempt { browser, impersonate: false },
        Attempt { browser, impersonate: true },
    ];
    if browser.is_some() {
        attempts.push(Attempt { browser: None, impersonate: true });
    }
    attempts
}

/// Vale la pena reintentar (bloqueo de la red, no un fallo de la app).
pub(crate) fn is_retryable(error: &str) -> bool {
    error.starts_with("yt-dlp failed") || error.starts_with("login required")
}

pub(crate) async fn run_yt_dlp_once(
    app: &AppHandle,
    url: &str,
    format_args: Vec<String>,
) -> Result<(PathBuf, String), String> {
    let tools = tools_dir(app)?;
    let yt = yt_dlp_path(&tools);
    let deno = deno_path(&tools);
    if !yt.is_file() || !deno.is_file() {
        return Err("tools not ready".to_string());
    }
    let out_dir = staging_dir(app)?;
    let app_for_thread = app.clone();
    let url = url.trim().to_string();
    // yt-dlp corre en un hilo aparte: su salida trae el progreso línea a línea.
    let downloaded = tauri::async_runtime::spawn_blocking(move || -> Result<(PathBuf, String), String> {
        let mut command = Command::new(&yt);
        // UTF-8 en su salida: en Windows Python escribe en la página de códigos
        // de la consola y los caracteres del título que no caben («｜», «：»,
        // acentos…) llegaban como «?» o rompían la lectura.
        command.env("PYTHONIOENCODING", "utf-8").env("PYTHONUTF8", "1");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .args(&format_args)
            .args([
                "--no-playlist",
                // Publicaciones con varias piezas (carrusel de Instagram, álbum
                // de X…): solo la primera, como un enlace de un solo video.
                "--playlist-items",
                "1",
                "--no-warnings",
                "--newline",
                "--js-runtimes",
                &format!("deno:{}", deno.to_string_lossy()),
                "--progress-template",
                "download:LTPROG %(progress._percent_str)s",
                "--print",
                "before_dl:LTTITLE %(title)s",
                "--print",
                "before_dl:LTID %(id)s",
                "--print",
                "after_move:LTFILE %(filepath)s",
                "-o",
                // Solo el id (ASCII) en el disco: el nombre con el título se
                // pone después aquí, en Unicode de verdad (ver named_download).
                &out_dir.join("%(id)s.%(ext)s").to_string_lossy(),
                &url,
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("could not start yt-dlp ({}): {e}", yt.display()))?;
        let stdout = child.stdout.take().ok_or("no output from yt-dlp")?;
        let mut title = String::new();
        let mut video_id = String::new();
        let mut file: Option<PathBuf> = None;
        // Por bytes: una línea con bytes que no son UTF-8 no corta la lectura.
        for raw in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
            let line = String::from_utf8_lossy(&raw);
            let line = line.trim_end_matches('\r');
            if let Some(percent) = parse_progress(line) {
                emit(&app_for_thread, "download", percent, "");
            } else if let Some(rest) = line.strip_prefix("LTTITLE ") {
                title = rest.trim().to_string();
                emit(&app_for_thread, "download", 0.0, title.clone());
            } else if let Some(rest) = line.strip_prefix("LTID ") {
                video_id = rest.trim().to_string();
            } else if let Some(rest) = line.strip_prefix("LTFILE ") {
                file = Some(PathBuf::from(rest.trim()));
            }
        }
        let mut stderr = String::new();
        if let Some(mut err) = child.stderr.take() {
            let _ = std::io::Read::read_to_string(&mut err, &mut stderr);
        }
        let status = child.wait().map_err(|e| e.to_string())?;
        if !status.success() {
            let last = stderr.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("");
            if needs_login(&stderr) {
                return Err(format!("login required: {last}"));
            }
            return Err(format!("yt-dlp failed: {last}"));
        }
        let file = find_download(&out_dir, file, &video_id)
            .ok_or_else(|| "yt-dlp did not leave the downloaded file".to_string())?;
        let file = named_download(&out_dir, &file, &title, &video_id);
        Ok((file, title))
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(downloaded)
}

/// Móvil (donde yt-dlp no corre): baja a la carpeta de descargas de YouTube el
/// archivo que descargó el separador (`…/api/v1/youtube/{id}/file`), para usarlo
/// igual que una descarga hecha aquí (biblioteca, videos, separar).
#[tauri::command]
pub async fn youtube_download_from_separator(
    app: AppHandle,
    url: String,
    token: Option<String>,
    file_name: String,
) -> Result<String, String> {
    let parsed = reqwest::Url::parse(&url).map_err(|e| format!("invalid separator URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("the separator URL must use http or https".to_string());
    }
    let clean: String = file_name
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(150)
        .collect();
    let clean = clean.trim().trim_matches('.');
    let clean = if clean.is_empty() { "youtube" } else { clean };
    let dest = staging_dir(&app)?.join(clean);
    let part = dest.with_extension("part");
    let client = reqwest::Client::builder()
        .user_agent(format!("LibreTracks/{}", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(60 * 30))
        .build()
        .map_err(|e| format!("http client build failed: {e}"))?;
    let mut request = client.get(parsed);
    if let Some(token) = token.filter(|token| !token.trim().is_empty()) {
        request = request.bearer_auth(token.trim());
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("could not reach the separator: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("the separator answered HTTP {}", response.status()));
    }
    let total = response.content_length().unwrap_or(0);
    let mut file = fs::File::create(&part).map_err(|e| format!("could not write the download: {e}"))?;
    let mut stream = response.bytes_stream();
    let mut done: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("download interrupted: {e}"))?;
        file.write_all(&chunk).map_err(|e| format!("could not write the download: {e}"))?;
        done += chunk.len() as u64;
        let percent = if total > 0 { done as f64 * 100.0 / total as f64 } else { -1.0 };
        emit(&app, "receive", percent, "");
    }
    drop(file);
    fs::rename(&part, &dest).map_err(|e| format!("could not finish the download: {e}"))?;
    Ok(dest.to_string_lossy().into_owned())
}

/// Descarga el VIDEO de `url` como MP4 (imagen H.264 hasta `max_height`, 1080 por
/// defecto, con el mejor audio AAC), unidos con ffmpeg sin recomprimir. H.264 es lo
/// que reproduce cualquier equipo (y el video de LibreTracks); si el video no lo
/// tiene, el mejor que haya.
#[tauri::command]
pub async fn youtube_download_video(
    app: AppHandle,
    url: String,
    max_height: Option<u32>,
    browser: Option<String>,
) -> Result<YoutubeDownloadResult, String> {
    if !is_media_url(&url) {
        return Err("not a supported link".to_string());
    }
    let ffmpeg = ffmpeg_path(&tools_dir(&app)?);
    if !ffmpeg.is_file() {
        return Err("tools not ready".to_string());
    }
    let h = max_height.unwrap_or(1080).clamp(144, 4320);
    let format = format!(
        "bv*[height<={h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<={h}]+ba[ext=m4a]/bv*[height<={h}]+ba/b[height<={h}]/b"
    );
    let (file, title) = run_yt_dlp(
        &app,
        &url,
        vec![
            "-f".into(),
            format,
            "--merge-output-format".into(),
            "mp4".into(),
            "--ffmpeg-location".into(),
            ffmpeg.to_string_lossy().into_owned(),
        ],
        browser.as_deref(),
    )
    .await?;
    let file_name = file
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(YoutubeDownloadResult {
        path: file.to_string_lossy().into_owned(),
        file_name,
        title,
        converted: false,
    })
}

/// Descarga el audio de `url`. `wav` = convertirlo a WAV de 24 bits (si no,
/// se queda el archivo original, sin tocar).
#[tauri::command]
pub async fn youtube_download_audio(
    app: AppHandle,
    url: String,
    wav: bool,
    browser: Option<String>,
) -> Result<YoutubeDownloadResult, String> {
    if !is_media_url(&url) {
        return Err("not a supported link".to_string());
    }
    // El mejor audio suelto; si la red solo da video con sonido (TikTok,
    // algunos de Facebook/X), ese archivo: de él se saca el audio al pasar a WAV.
    let downloaded = run_yt_dlp(
        &app,
        &url,
        vec![
            "-f".into(),
            "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio/best[ext=mp4]/best".into(),
        ],
        browser.as_deref(),
    )
    .await?;

    let (file, title) = downloaded;
    // A WAV si se puede; si YouTube solo dio un formato que la app no sabe
    // decodificar aquí (Opus), se queda el original: el motor lo lee igual.
    let mut converted = false;
    let final_path = if wav {
        emit(&app, "convert", -1.0, "");
        let target = file.with_extension("wav");
        let source = file.clone();
        let destination = target.clone();
        let ffmpeg = ffmpeg_tool(&app).ok();
        let result =
            tauri::async_runtime::spawn_blocking(move || convert_to_wav24(ffmpeg.as_deref(), &source, &destination))
            .await
            .map_err(|e| e.to_string())?;
        if result.is_ok() {
            converted = true;
            let _ = fs::remove_file(&file);
            target
        } else {
            let _ = fs::remove_file(&target);
            file
        }
    } else {
        file
    };
    let file_name = final_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(YoutubeDownloadResult {
        path: final_path.to_string_lossy().into_owned(),
        file_name,
        title: if title.is_empty() {
            final_path
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default()
        } else {
            title
        },
        converted,
    })
}

/// The file yt-dlp left: the path it reported when it exists, else the one
/// named after the video id (its output template), whatever the extension.
pub(crate) fn find_download(out_dir: &Path, reported: Option<PathBuf>, video_id: &str) -> Option<PathBuf> {
    if let Some(path) = reported.filter(|path| path.is_file()) {
        return Some(path);
    }
    if video_id.is_empty() {
        return None;
    }
    fs::read_dir(out_dir)
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
        .filter(|path| path.file_stem().and_then(|stem| stem.to_str()) == Some(video_id))
        .find(|path| path.extension().and_then(|ext| ext.to_str()) != Some("part"))
}

/// Rename `<id>.<ext>` to «<title> [<id>].<ext>», with only characters every
/// system accepts in a file name. Keeps the id name if the rename fails.
pub(crate) fn named_download(out_dir: &Path, file: &Path, title: &str, video_id: &str) -> PathBuf {
    let clean: String = title
        .chars()
        .map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let clean: String = clean.chars().take(100).collect();
    let clean = clean.trim_end_matches(['.', ' ']).to_string();
    if clean.is_empty() {
        return file.to_path_buf();
    }
    let ext = file.extension().and_then(|ext| ext.to_str()).unwrap_or("m4a");
    let name = if video_id.is_empty() {
        format!("{clean}.{ext}")
    } else {
        format!("{clean} [{video_id}].{ext}")
    };
    let target = out_dir.join(name);
    if target == file {
        return target;
    }
    let _ = fs::remove_file(&target);
    match fs::rename(file, &target) {
        Ok(()) => target,
        Err(_) => file.to_path_buf(),
    }
}

/// Los bytes de un archivo descargado (para mandarlo al separador).
#[tauri::command(async)]
pub fn youtube_read_file(app: AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
    let staging = staging_dir(&app)?;
    let path = PathBuf::from(path);
    let canonical = path
        .canonicalize()
        .map_err(|e| format!("the downloaded file is missing ({}): {e}", path.display()))?;
    if !canonical.starts_with(staging.canonicalize().map_err(|e| e.to_string())?) {
        return Err("only downloaded files can be read".to_string());
    }
    let bytes = fs::read(&canonical).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Copia un archivo descargado a la carpeta que eligió el usuario, sin pisar
/// nada de lo que ya haya. Devuelve la ruta final.
#[tauri::command(async)]
pub fn youtube_save_to(app: AppHandle, path: String, dir: String) -> Result<String, String> {
    let staging = staging_dir(&app)?;
    save_to(&staging, Path::new(&path), Path::new(&dir)).map(|dest| dest.to_string_lossy().into_owned())
}

pub(crate) fn save_to(staging: &Path, path: &Path, dir: &Path) -> Result<PathBuf, String> {
    let canonical = path
        .canonicalize()
        .map_err(|e| format!("the downloaded file is missing ({}): {e}", path.display()))?;
    if !canonical.starts_with(staging.canonicalize().map_err(|e| e.to_string())?) {
        return Err("only downloaded files can be saved".to_string());
    }
    if !dir.is_dir() {
        return Err("the chosen folder does not exist".to_string());
    }
    let name = canonical
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or_else(|| "invalid file name".to_string())?;
    let dest = super::separator::unique_path(dir, name);
    fs::copy(&canonical, &dest).map_err(|e| format!("could not save the file: {e}"))?;
    Ok(dest)
}

/// Decodifica (AAC/MP3/FLAC/…) a WAV de 24 bits a la frecuencia original.
pub(crate) fn decode_to_wav24(src: &Path, dst: &Path) -> Result<(), String> {
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    let file = fs::File::open(src).map_err(|e| format!("open {src:?}: {e}"))?;
    let mut hint = Hint::new();
    if let Some(ext) = src.extension().and_then(|v| v.to_str()) {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            MediaSourceStream::new(Box::new(file), Default::default()),
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|_| "this audio format cannot be converted to WAV; download it as original".to_string())?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| format!("no audio track in {src:?}"))?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params.clone(), &DecoderOptions::default())
        .map_err(|_| "this audio format cannot be converted to WAV; download it as original".to_string())?;
    // La frecuencia y los canales del WAV salen del audio YA decodificado, no
    // de lo que dice el contenedor: en HE-AAC (TikTok, Instagram…) el MP4 dice
    // 44,1 kHz pero el decodificador da 22,05 kHz, y escribir 44,1 hacía que
    // sonara al doble de velocidad y con el tono alto.
    let mut writer: Option<(hound::WavWriter<std::io::BufWriter<fs::File>>, usize)> = None;
    const MAX_24: f32 = 8_388_607.0;
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(symphonia::core::errors::Error::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(e) => return Err(format!("decode {src:?}: {e}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            Err(symphonia::core::errors::Error::DecodeError(_)) => continue,
            Err(e) => return Err(format!("decode packet {src:?}: {e}")),
        };
        let spec = *decoded.spec();
        let source_channels = spec.channels.count().max(1);
        if writer.is_none() {
            let channels = source_channels.clamp(1, 2);
            let created = hound::WavWriter::create(
                dst,
                hound::WavSpec {
                    channels: channels as u16,
                    sample_rate: spec.rate,
                    bits_per_sample: 24,
                    sample_format: hound::SampleFormat::Int,
                },
            )
            .map_err(|e| format!("create wav {dst:?}: {e}"))?;
            writer = Some((created, channels));
        }
        let Some((writer, channels)) = writer.as_mut() else {
            continue;
        };
        let channels = *channels;
        let mut buffer = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        buffer.copy_interleaved_ref(decoded);
        for frame in buffer.samples().chunks(source_channels) {
            for channel in 0..channels {
                let sample = frame[channel.min(source_channels - 1)];
                writer
                    .write_sample((sample.clamp(-1.0, 1.0) * MAX_24).round() as i32)
                    .map_err(|e| format!("write sample: {e}"))?;
            }
        }
    }
    let (writer, _) = writer.ok_or_else(|| format!("no audio could be decoded from {src:?}"))?;
    writer.finalize().map_err(|e| format!("finish wav: {e}"))
}

/// A WAV de 24 bits con ffmpeg si ya está (decodifica bien el HE-AAC de
/// TikTok/Instagram, a su calidad completa); si no, con el decodificador de
/// la app.
pub(crate) fn convert_to_wav24(ffmpeg: Option<&Path>, src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(ffmpeg) = ffmpeg.filter(|path| path.is_file()) {
        let mut command = Command::new(ffmpeg);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let status = command
            .args(["-nostdin", "-y", "-loglevel", "error", "-i"])
            .arg(src)
            .args(["-map", "0:a:0", "-vn", "-c:a", "pcm_s24le"])
            .arg(dst)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if matches!(status, Ok(status) if status.success()) && dst.is_file() {
            return Ok(());
        }
        let _ = fs::remove_file(dst);
    }
    decode_to_wav24(src, dst)
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_title_windows_cannot_store_still_names_the_file() {
        let dir = std::env::temp_dir().join(format!("lt-yt-name-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("abc123.m4a");
        fs::write(&file, b"x").unwrap();
        // yt-dlp reported a path with «?» where «｜» was: it does not exist.
        let found = find_download(&dir, Some(dir.join("Way Maker ? Live.m4a")), "abc123").unwrap();
        assert_eq!(found, file);
        let named = named_download(&dir, &found, "Way Maker | Live: Canción", "abc123");
        assert_eq!(named.file_name().unwrap().to_str().unwrap(), "Way Maker Live Canción [abc123].m4a");
        assert!(named.is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    use super::{cookies_browser, decode_to_wav24, download_attempts, is_retryable, Attempt, find_download, is_media_url, named_download, needs_login, parse_progress, platform_assets};
    use std::fs;

    #[test]
    fn public_links_of_any_network_are_accepted() {
        assert!(is_media_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
        assert!(is_media_url("https://youtu.be/dQw4w9WgXcQ"));
        assert!(is_media_url("https://music.youtube.com/watch?v=abc"));
        assert!(is_media_url("https://www.tiktok.com/@user/video/7300000000000000000"));
        assert!(is_media_url("https://vm.tiktok.com/ZMabc/"));
        assert!(is_media_url("https://www.instagram.com/reel/Cabc123/"));
        assert!(is_media_url("https://x.com/user/status/1"));
        assert!(is_media_url("https://soundcloud.com/artist/song"));
        assert!(!is_media_url("file:///etc/passwd"));
        assert!(!is_media_url("--exec rm"));
        assert!(!is_media_url("http://localhost:8080/a"));
        assert!(!is_media_url("http://192.168.1.10/a"));
        assert!(!is_media_url("http://127.0.0.1/a"));
        assert!(!is_media_url("http://printer.local/a"));
        assert!(!is_media_url("ftp://example.com/a"));
    }

    #[test]
    fn a_blocked_download_retries_as_chrome_and_then_without_the_session() {
        assert_eq!(
            download_attempts(None),
            vec![
                Attempt { browser: None, impersonate: false },
                Attempt { browser: None, impersonate: true },
            ]
        );
        assert_eq!(
            download_attempts(Some("chrome")),
            vec![
                Attempt { browser: Some("chrome"), impersonate: false },
                Attempt { browser: Some("chrome"), impersonate: true },
                Attempt { browser: None, impersonate: true },
            ]
        );
        assert!(is_retryable("yt-dlp failed: ERROR: [TikTok] 1: Unable to download webpage: HTTP Error 403: Forbidden"));
        assert!(!is_retryable("tools not ready"));
    }

    #[test]
    fn only_known_browsers_lend_their_session() {
        assert_eq!(cookies_browser(Some("Firefox")), Some("firefox"));
        assert_eq!(cookies_browser(Some("chrome")), Some("chrome"));
        assert_eq!(cookies_browser(Some("firefox:/tmp/x")), None);
        assert_eq!(cookies_browser(Some("")), None);
        assert_eq!(cookies_browser(None), None);
        assert!(needs_login("ERROR: [Instagram] abc: Requested content is not available, rate-limit reached or login required. Use --cookies-from-browser"));
        assert!(!needs_login("ERROR: Unable to download webpage: HTTP Error 404"));
    }

    #[test]
    fn progress_lines_are_read() {
        assert_eq!(parse_progress("LTPROG  42.3%"), Some(42.3));
        assert_eq!(parse_progress("LTPROG 100.0%"), Some(100.0));
        assert_eq!(parse_progress("[download] something"), None);
    }

    #[test]
    fn every_desktop_system_has_its_tools() {
        assert_eq!(platform_assets("macos", "aarch64").unwrap().1, "deno-aarch64-apple-darwin.zip");
        assert_eq!(platform_assets("macos", "x86_64").unwrap().0, "yt-dlp_macos");
        assert_eq!(platform_assets("windows", "x86_64").unwrap().0, "yt-dlp.exe");
        assert!(platform_assets("ios", "aarch64").is_none());
        assert_eq!(super::ffmpeg_asset("macos", "x86_64"), Some("ffmpeg-darwin-x64.gz"));
        assert_eq!(super::ffmpeg_asset("macos", "aarch64"), Some("ffmpeg-darwin-arm64.gz"));
        assert_eq!(super::ffmpeg_asset("windows", "x86_64"), Some("ffmpeg-win32-x64.gz"));
        assert!(super::ffmpeg_asset("android", "aarch64").is_none());
    }

    #[test]
    fn audio_converts_to_a_24_bit_wav() {
        // Un WAV de 16 bits de entrada (el decodificador es el mismo para AAC).
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("in.wav");
        let mut writer = hound::WavWriter::create(
            &src,
            hound::WavSpec { channels: 2, sample_rate: 44_100, bits_per_sample: 16, sample_format: hound::SampleFormat::Int },
        )
        .unwrap();
        for i in 0..4410 {
            let v = ((i as f32 / 20.0).sin() * 16000.0) as i16;
            writer.write_sample(v).unwrap();
            writer.write_sample(v).unwrap();
        }
        writer.finalize().unwrap();
        let dst = dir.path().join("out.wav");
        decode_to_wav24(&src, &dst).unwrap();
        let reader = hound::WavReader::open(&dst).unwrap();
        assert_eq!(reader.spec().bits_per_sample, 24);
        assert_eq!(reader.spec().sample_rate, 44_100);
        assert_eq!(reader.duration(), 4410);
    }

    #[test]
    fn an_aac_in_mp4_keeps_its_speed_when_converted() {
        // Con el ffmpeg del sistema (si lo hay): AAC en MP4, como TikTok.
        let Some(ffmpeg) = ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg"]
            .iter()
            .map(std::path::Path::new)
            .find(|path| path.is_file())
        else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("in.mp4");
        let made = std::process::Command::new(ffmpeg)
            .args(["-nostdin", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2", "-c:a", "aac"])
            .arg(&src)
            .status()
            .unwrap();
        assert!(made.success());
        for use_ffmpeg in [true, false] {
            let dst = dir.path().join(format!("out-{use_ffmpeg}.wav"));
            super::convert_to_wav24(use_ffmpeg.then_some(ffmpeg), &src, &dst).unwrap();
            let reader = hound::WavReader::open(&dst).unwrap();
            assert_eq!(reader.spec().bits_per_sample, 24);
            let seconds = reader.duration() as f64 / reader.spec().sample_rate as f64;
            assert!((seconds - 2.0).abs() < 0.1, "{seconds} s");
        }
    }

    #[test]
    fn saving_copies_only_downloads_and_never_overwrites() {
        let staging = tempfile::tempdir().unwrap();
        let file = staging.path().join("Canción.wav");
        std::fs::write(&file, b"audio").unwrap();
        let out = tempfile::tempdir().unwrap();
        let first = super::save_to(staging.path(), &file, out.path()).unwrap();
        assert_eq!(first, out.path().join("Canción.wav"));
        let second = super::save_to(staging.path(), &file, out.path()).unwrap();
        assert_eq!(second, out.path().join("Canción (2).wav"));
        let outside = out.path().join("Canción.wav");
        assert!(super::save_to(staging.path(), &outside, out.path()).is_err());
    }
}
