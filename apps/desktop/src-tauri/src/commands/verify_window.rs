//! «Abrir en una ventana»: cuando una red (TikTok sobre todo) bloquea la
//! descarga porque cree que es un robot, se abre la página en una ventana de
//! la app para que la persona pase la verificación ella misma (deslizar la
//! pieza, iniciar sesión…). Con esa sesión de verdad se baja el archivo:
//!
//! - TikTok: en cuanto la página del video carga, un script de la propia
//!   ventana lee las direcciones del video (las mismas que usa su
//!   reproductor) y la app lo descarga con las cookies y el navegador de esa
//!   ventana. La ventana se cierra sola.
//! - Otras redes (o si TikTok no dio el video): al cerrar la ventana, yt-dlp
//!   lo intenta con las cookies de esa ventana.
//!
//! La página nunca puede llamar a la app: el script solo navega a una
//! dirección inventada (`https://libretracks.invalid/…`) que la app
//! intercepta y no carga. Solo escritorio.

use serde::Deserialize;
use tauri::AppHandle;

use super::youtube::YoutubeDownloadResult;

/// Dirección inventada por la que el script de la ventana avisa a la app
/// (`.invalid` nunca existe en internet).
pub(crate) const CALLBACK_HOST: &str = "libretracks.invalid";

/// Lo que el script lee de la página de un video de TikTok.
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
pub(crate) struct PageMedia {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    /// Direcciones del video (con sonido), de mejor a peor.
    #[serde(default)]
    pub video: Vec<String>,
    /// Solo el sonido (la «música» de TikTok), por si no hay video.
    #[serde(default)]
    pub audio: Vec<String>,
    /// El navegador de la ventana: hay que pedir el archivo con el mismo.
    #[serde(default)]
    pub ua: String,
}

/// Lee lo que el script mandó en `https://libretracks.invalid/done?d=<json>`.
pub(crate) fn parse_callback(url: &tauri::Url) -> Option<PageMedia> {
    if url.host_str() != Some(CALLBACK_HOST) {
        return None;
    }
    let json = url.query_pairs().find(|(key, _)| key == "d")?.1.into_owned();
    let media: PageMedia = serde_json::from_str(&json).ok()?;
    let usable = |list: &[String]| list.iter().any(|link| link.starts_with("https://"));
    (usable(&media.video) || usable(&media.audio)).then_some(media)
}

/// Un enlace de TikTok (los de la app, `vm.`/`vt.`, también).
pub(crate) fn is_tiktok(raw: &str) -> bool {
    tauri::Url::parse(raw.trim())
        .ok()
        .and_then(|url| url.host_str().map(|host| host.to_ascii_lowercase()))
        .is_some_and(|host| host == "tiktok.com" || host.ends_with(".tiktok.com"))
}

/// Cookies en el formato de texto de Netscape, el que lee `yt-dlp --cookies`.
pub(crate) fn netscape_cookies(cookies: &[(String, String, String, String, bool, bool, i64)]) -> String {
    let mut text = String::from("# Netscape HTTP Cookie File\n");
    for (domain, path, name, value, secure, http_only, expires) in cookies {
        if domain.is_empty() || name.is_empty() || name.contains(['\t', '\n']) || value.contains(['\t', '\n']) {
            continue;
        }
        let subdomains = if domain.starts_with('.') { "TRUE" } else { "FALSE" };
        let prefix = if *http_only { "#HttpOnly_" } else { "" };
        let path = if path.is_empty() { "/" } else { path };
        let secure = if *secure { "TRUE" } else { "FALSE" };
        text.push_str(&format!(
            "{prefix}{domain}\t{subdomains}\t{path}\t{secure}\t{expires}\t{name}\t{value}\n"
        ));
    }
    text
}

/// El script que corre en la ventana. Solo hace algo en tiktok.com: busca los
/// datos del video que la propia página trae y se los pasa a la app.
const TIKTOK_SCRIPT: &str = r#"
(function () {
  if (window.top !== window) return;
  if (!/(^|\.)tiktok\.com$/i.test(location.hostname)) return;
  var sent = false;
  var started = Date.now();
  function add(list, value) {
    if (typeof value === "string" && value.indexOf("https://") === 0 && list.indexOf(value) < 0) list.push(value);
  }
  function addAll(list, addr) {
    if (!addr) return;
    if (typeof addr === "string") return add(list, addr);
    (addr.UrlList || addr.url_list || []).forEach(function (u) { add(list, u); });
  }
  function send(payload) {
    sent = true;
    payload.ua = navigator.userAgent;
    location.href = "https://libretracks.invalid/done?d=" + encodeURIComponent(JSON.stringify(payload));
  }
  function fromPage() {
    var el = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
    if (!el) return null;
    var data;
    try { data = JSON.parse(el.textContent || ""); } catch (e) { return null; }
    var scope = (data && data.__DEFAULT_SCOPE__) || {};
    var detail = scope["webapp.video-detail"];
    var item = detail && detail.itemInfo && detail.itemInfo.itemStruct;
    if (!item) return null;
    var v = item.video || {};
    var h264 = [], other = [];
    (v.bitrateInfo || []).slice().sort(function (a, b) { return (b.Bitrate || 0) - (a.Bitrate || 0); })
      .forEach(function (b) {
        var codec = String(b.CodecType || "").toLowerCase();
        addAll(codec.indexOf("h264") >= 0 ? h264 : other, b.PlayAddr);
      });
    var video = [];
    h264.forEach(function (u) { add(video, u); });
    add(video, v.playAddr);
    add(video, v.downloadAddr);
    other.forEach(function (u) { add(video, u); });
    var audio = [];
    add(audio, item.music && item.music.playUrl);
    if (!video.length && !audio.length) return null;
    return { id: String(item.id || ""), title: String(item.desc || ""), video: video, audio: audio };
  }
  function fromPlayer() {
    if (!/\/video\//.test(location.pathname) || Date.now() - started < 6000) return null;
    var el = document.querySelector("video");
    var src = el && (el.currentSrc || el.src);
    if (!src || src.indexOf("https://") !== 0) return null;
    var m = location.pathname.match(/\/video\/(\d+)/);
    return { id: m ? m[1] : "", title: document.title || "", video: [src], audio: [] };
  }
  setInterval(function () {
    if (sent) return;
    var payload = fromPage() || fromPlayer();
    if (payload) send(payload);
  }, 1000);
})();
"#;

/// Navegador que dice ser la ventana en Mac: el de WKWebView a secas no dice
/// «Safari» y algunas redes lo tratan como raro.
#[cfg(target_os = "macos")]
const MAC_USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";

/// Descarga `url` abriendo la página en una ventana para que la persona pase
/// la verificación. `video` = el MP4; si no, el audio (`wav` = pasarlo a WAV).
#[tauri::command]
pub async fn youtube_download_verified(
    app: AppHandle,
    url: String,
    video: bool,
    wav: bool,
    max_height: Option<u32>,
) -> Result<YoutubeDownloadResult, String> {
    #[cfg(desktop)]
    {
        desktop::download_verified(app, url, video, wav, max_height).await
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, url, video, wav, max_height);
        Err("not available on this device".to_string())
    }
}

#[cfg(desktop)]
mod desktop {
    use std::{fs, io::Write, path::PathBuf, time::Duration};

    use futures_util::StreamExt;
    use tauri::{webview::Cookie, AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
    use tokio::sync::mpsc;

    use super::super::youtube::{
        convert_to_wav24, emit, ffmpeg_tool, is_media_url, named_download, run_yt_dlp_once, staging_dir,
        YoutubeDownloadResult,
    };
    use super::{is_tiktok, netscape_cookies, parse_callback, PageMedia, TIKTOK_SCRIPT};

    const LABEL: &str = "lt-verify";
    /// Si en este tiempo no pasa nada, se da por abandonado.
    const TIMEOUT: Duration = Duration::from_secs(15 * 60);

    enum Signal {
        Media(PageMedia),
        Closed,
    }

    pub(super) async fn download_verified(
        app: AppHandle,
        url: String,
        video: bool,
        wav: bool,
        max_height: Option<u32>,
    ) -> Result<YoutubeDownloadResult, String> {
        let url = url.trim().to_string();
        if !is_media_url(&url) {
            return Err("not a supported link".to_string());
        }
        let page: tauri::Url = url.parse().map_err(|_| "not a supported link".to_string())?;
        if let Some(old) = app.get_webview_window(LABEL) {
            let _ = old.destroy();
        }
        emit(&app, "verify", -1.0, "");

        let (tx, mut rx) = mpsc::unbounded_channel::<Signal>();
        let nav_tx = tx.clone();
        let builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(page.clone()))
            .title("LibreTracks")
            .inner_size(480.0, 820.0)
            .min_inner_size(360.0, 480.0)
            .center()
            .focused(true)
            .initialization_script(TIKTOK_SCRIPT)
            .on_navigation(move |target| {
                if target.host_str() == Some(super::CALLBACK_HOST) {
                    if let Some(media) = parse_callback(target) {
                        let _ = nav_tx.send(Signal::Media(media));
                    }
                    return false;
                }
                true
            });
        #[cfg(target_os = "macos")]
        let builder = builder.user_agent(super::MAC_USER_AGENT);
        let window = builder.build().map_err(|e| format!("could not open the window: {e}"))?;

        // Cerrar la ventana = «ya está, prueba con esta sesión». Se retiene el
        // cierre para poder leer antes sus cookies.
        let close_tx = tx.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = close_tx.send(Signal::Closed);
            }
        });
        drop(tx);

        let signal = tokio::time::timeout(TIMEOUT, rx.recv()).await.ok().flatten();
        let Some(signal) = signal else {
            let _ = window.destroy();
            return Err("verification cancelled".to_string());
        };
        let current = window.url().ok();
        let cookies = read_cookies(&window, &page, current.as_ref());
        let _ = window.destroy();

        match signal {
            Signal::Media(media) => {
                match fetch_media(&app, &media, &cookies, video, wav).await {
                    Ok(done) => Ok(done),
                    // Si el archivo no bajó directo, lo intenta yt-dlp con la sesión.
                    Err(direct) => with_yt_dlp(&app, &url, &cookies, &media.ua, video, wav, max_height)
                        .await
                        .map_err(|_| direct),
                }
            }
            Signal::Closed => {
                let ua = default_user_agent();
                with_yt_dlp(&app, &url, &cookies, &ua, video, wav, max_height).await
            }
        }
    }

    fn default_user_agent() -> String {
        #[cfg(target_os = "macos")]
        {
            super::MAC_USER_AGENT.to_string()
        }
        #[cfg(not(target_os = "macos"))]
        {
            String::new()
        }
    }

    /// Las cookies de la ventana para la página (y donde terminó, si cambió).
    fn read_cookies(window: &WebviewWindow, page: &tauri::Url, current: Option<&tauri::Url>) -> Vec<Cookie<'static>> {
        let mut all: Vec<Cookie<'static>> = Vec::new();
        let mut urls = vec![page.clone()];
        if let Some(current) = current {
            if current.scheme() == "https" {
                urls.push(current.clone());
            }
        }
        if is_tiktok(page.as_str()) {
            if let Ok(home) = "https://www.tiktok.com/".parse() {
                urls.push(home);
            }
        }
        for url in urls {
            for cookie in window.cookies_for_url(url).unwrap_or_default() {
                let same = all
                    .iter()
                    .any(|seen| seen.name() == cookie.name() && seen.domain() == cookie.domain() && seen.path() == cookie.path());
                if !same {
                    all.push(cookie);
                }
            }
        }
        all
    }

    /// El encabezado `Cookie` para pedir `target`: las de su dominio.
    fn cookie_header(cookies: &[Cookie<'static>], target: &str) -> String {
        let host = tauri::Url::parse(target)
            .ok()
            .and_then(|url| url.host_str().map(|h| h.to_ascii_lowercase()))
            .unwrap_or_default();
        cookies
            .iter()
            .filter(|cookie| {
                let domain = cookie.domain().unwrap_or("").trim_start_matches('.').to_ascii_lowercase();
                !domain.is_empty() && (host == domain || host.ends_with(&format!(".{domain}")))
            })
            .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
            .collect::<Vec<_>>()
            .join("; ")
    }

    fn cookie_rows(cookies: &[Cookie<'static>]) -> Vec<(String, String, String, String, bool, bool, i64)> {
        cookies
            .iter()
            .map(|cookie| {
                let expires = cookie
                    .expires()
                    .and_then(|expiration| expiration.datetime())
                    .map(|when| when.unix_timestamp())
                    .unwrap_or(0);
                (
                    cookie.domain().unwrap_or("").to_string(),
                    cookie.path().unwrap_or("/").to_string(),
                    cookie.name().to_string(),
                    cookie.value().to_string(),
                    cookie.secure().unwrap_or(false),
                    cookie.http_only().unwrap_or(false),
                    expires,
                )
            })
            .collect()
    }

    /// Baja el archivo que el reproductor de la página usa, con la misma sesión.
    async fn fetch_media(
        app: &AppHandle,
        media: &PageMedia,
        cookies: &[Cookie<'static>],
        video: bool,
        wav: bool,
    ) -> Result<YoutubeDownloadResult, String> {
        let out_dir = staging_dir(app)?;
        let id: String = media.id.chars().filter(|c| c.is_ascii_alphanumeric()).take(40).collect();
        let id = if id.is_empty() { "tiktok".to_string() } else { id };
        // Para el audio sirve igual el video (de él se saca el sonido); la
        // «música» suelta solo si no hay video.
        let mut links: Vec<(&String, &str)> = media.video.iter().map(|link| (link, "mp4")).collect();
        links.extend(media.audio.iter().map(|link| (link, "m4a")));
        let client = reqwest::Client::builder()
            .user_agent(if media.ua.is_empty() { "Mozilla/5.0" } else { media.ua.as_str() })
            .build()
            .map_err(|e| format!("http client build failed: {e}"))?;
        let mut last_error = "HTTP Error 403: Forbidden".to_string();
        for (link, ext) in links {
            if !link.starts_with("https://") {
                continue;
            }
            if video && ext != "mp4" {
                continue;
            }
            let dest = out_dir.join(format!("{id}.{ext}"));
            match fetch_one(app, &client, link, cookies, &dest, &media.title).await {
                Ok(()) => return finish(app, dest, &out_dir, &media.title, &id, video, wav).await,
                Err(error) => last_error = error,
            }
        }
        Err(format!("yt-dlp failed: {last_error}"))
    }

    async fn fetch_one(
        app: &AppHandle,
        client: &reqwest::Client,
        link: &str,
        cookies: &[Cookie<'static>],
        dest: &PathBuf,
        title: &str,
    ) -> Result<(), String> {
        let mut request = client
            .get(link)
            .header("Referer", "https://www.tiktok.com/")
            .header("Range", "bytes=0-");
        let cookie = cookie_header(cookies, link);
        if !cookie.is_empty() {
            request = request.header("Cookie", cookie);
        }
        let response = request.send().await.map_err(|e| e.to_string())?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!("HTTP Error {}: {}", status.as_u16(), status.canonical_reason().unwrap_or("")));
        }
        let is_page = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|kind| kind.contains("text/html"));
        if is_page {
            return Err("the network sent a page, not the file".to_string());
        }
        let total = response.content_length().unwrap_or(0);
        let part = dest.with_extension("part");
        let mut file = fs::File::create(&part).map_err(|e| e.to_string())?;
        let mut stream = response.bytes_stream();
        let mut done: u64 = 0;
        emit(app, "download", 0.0, title.to_string());
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| e.to_string())?;
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            done += chunk.len() as u64;
            let percent = if total > 0 { done as f64 * 100.0 / total as f64 } else { -1.0 };
            emit(app, "download", percent, "");
        }
        drop(file);
        if done < 1024 {
            let _ = fs::remove_file(&part);
            return Err("the file came empty".to_string());
        }
        fs::rename(&part, dest).map_err(|e| e.to_string())
    }

    /// Le pone el título por nombre y, si es audio y se pidió, lo pasa a WAV.
    async fn finish(
        app: &AppHandle,
        file: PathBuf,
        out_dir: &std::path::Path,
        title: &str,
        id: &str,
        video: bool,
        wav: bool,
    ) -> Result<YoutubeDownloadResult, String> {
        let file = named_download(out_dir, &file, title, id);
        let mut converted = false;
        let final_path = if !video && wav {
            emit(app, "convert", -1.0, "");
            let target = file.with_extension("wav");
            let (source, destination) = (file.clone(), target.clone());
            let ffmpeg = ffmpeg_tool(app).ok();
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
        let title = if title.trim().is_empty() {
            final_path
                .file_stem()
                .map(|stem| stem.to_string_lossy().into_owned())
                .unwrap_or_default()
        } else {
            title.trim().to_string()
        };
        Ok(YoutubeDownloadResult {
            path: final_path.to_string_lossy().into_owned(),
            file_name,
            title,
            converted,
        })
    }

    /// yt-dlp con las cookies de la ventana y su mismo navegador.
    async fn with_yt_dlp(
        app: &AppHandle,
        url: &str,
        cookies: &[Cookie<'static>],
        ua: &str,
        video: bool,
        wav: bool,
        max_height: Option<u32>,
    ) -> Result<YoutubeDownloadResult, String> {
        let out_dir = staging_dir(app)?;
        let jar = out_dir.join("verified-cookies.txt");
        fs::write(&jar, netscape_cookies(&cookie_rows(cookies))).map_err(|e| e.to_string())?;
        let mut args: Vec<String> = Vec::new();
        if video {
            let h = max_height.unwrap_or(1080).clamp(144, 4320);
            args.extend([
                "-f".into(),
                format!("bv*[height<={h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<={h}]+ba[ext=m4a]/bv*[height<={h}]+ba/b[height<={h}]/b"),
                "--merge-output-format".into(),
                "mp4".into(),
                "--ffmpeg-location".into(),
                ffmpeg_tool(app)?.to_string_lossy().into_owned(),
            ]);
        } else {
            args.extend([
                "-f".into(),
                "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio/best[ext=mp4]/best".into(),
            ]);
        }
        args.extend(["--cookies".into(), jar.to_string_lossy().into_owned()]);
        if !ua.is_empty() {
            args.extend(["--user-agent".into(), ua.to_string()]);
        }
        emit(app, "download", -1.0, "");
        let result = run_yt_dlp_once(app, url, args).await;
        let _ = fs::remove_file(&jar);
        let (file, title) = result?;
        if video {
            let file_name = file
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            return Ok(YoutubeDownloadResult {
                path: file.to_string_lossy().into_owned(),
                file_name,
                title,
                converted: false,
            });
        }
        // Ya tiene el nombre con el título: finish no lo vuelve a cambiar.
        let id = String::new();
        finish(app, file, &out_dir, "", &id, false, wav)
            .await
            .map(|mut done| {
                if !title.is_empty() {
                    done.title = title;
                }
                done
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_tiktok_links_are_tiktok() {
        assert!(is_tiktok("https://www.tiktok.com/@a/video/123"));
        assert!(is_tiktok("https://vm.tiktok.com/ZMabc/"));
        assert!(!is_tiktok("https://www.instagram.com/reel/abc/"));
        assert!(!is_tiktok("https://nottiktok.com/video/1"));
    }

    #[test]
    fn the_window_script_reports_through_the_invented_address() {
        let ok: tauri::Url = format!(
            "https://{CALLBACK_HOST}/done?d={}",
            "%7B%22id%22%3A%227%22%2C%22title%22%3A%22hola%20mundo%22%2C%22video%22%3A%5B%22https%3A%2F%2Fv16.tiktok.com%2Fa.mp4%22%5D%2C%22ua%22%3A%22UA%22%7D"
        )
        .parse()
        .unwrap();
        let media = parse_callback(&ok).expect("media");
        assert_eq!(media.id, "7");
        assert_eq!(media.title, "hola mundo");
        assert_eq!(media.video, vec!["https://v16.tiktok.com/a.mp4".to_string()]);
        assert_eq!(media.ua, "UA");

        let other: tauri::Url = "https://www.tiktok.com/done?d=%7B%7D".parse().unwrap();
        assert!(parse_callback(&other).is_none());
        let without_links: tauri::Url = format!("https://{CALLBACK_HOST}/done?d=%7B%22video%22%3A%5B%22http%3A%2F%2Fx%22%5D%7D")
            .parse()
            .unwrap();
        assert!(parse_callback(&without_links).is_none());
    }

    #[test]
    fn cookies_are_written_for_yt_dlp() {
        let text = netscape_cookies(&[
            (".tiktok.com".into(), "/".into(), "ttwid".into(), "abc".into(), true, true, 1900000000),
            ("www.tiktok.com".into(), "".into(), "msToken".into(), "x".into(), false, false, 0),
            ("".into(), "/".into(), "skip".into(), "x".into(), false, false, 0),
        ]);
        assert!(text.starts_with("# Netscape HTTP Cookie File\n"));
        assert!(text.contains("#HttpOnly_.tiktok.com\tTRUE\t/\tTRUE\t1900000000\tttwid\tabc\n"));
        assert!(text.contains("www.tiktok.com\tFALSE\t/\tFALSE\t0\tmsToken\tx\n"));
        assert!(!text.contains("skip"));
    }
}
