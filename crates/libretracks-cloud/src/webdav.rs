//! Synology (o cualquier servidor WebDAV: Nextcloud, ownCloud…) como nube.
//!
//! No hay OAuth: la dirección del servidor, un usuario y su contraseña (un
//! usuario propio del NAS, con permiso solo a su carpeta). La misma estructura que
//! las otras nubes, dentro de la carpeta compartida que se indique:
//!
//! ```text
//! https://nas.ejemplo.com:5006/<carpeta>/LibreTracks/{Songs,Sessions,Templates}
//! ```
//!
//! Siempre por HTTPS: la contraseña va en cada petición (Basic). Sin reanudar
//! subidas (WebDAV no tiene un estándar para eso): un NAS suele estar cerca.

use std::path::Path;

use async_trait::async_trait;
use base64::Engine;
use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;

use crate::{CancelFn, CloudError, CloudStorage, ProgressFn, Quota, RemoteFile, RemoteFolder};

const PROVIDER: &str = "Synology";

/// Lo que se guarda en el llavero del sistema para conectarse.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WebdavAccount {
    /// `https://nas.ejemplo.com:5006/musica` (la carpeta compartida incluida).
    pub url: String,
    pub user: String,
    pub password: String,
}

impl WebdavAccount {
    /// La dirección sin barra final; solo HTTPS (la contraseña viaja en cada petición).
    pub fn normalized(mut self) -> Result<Self, CloudError> {
        let url = self.url.trim().trim_end_matches('/').to_string();
        let parsed = url::Url::parse(&url)
            .map_err(|_| CloudError::Network("la dirección del NAS no es válida".into()))?;
        if parsed.scheme() != "https" {
            return Err(CloudError::Network(
                "usa una dirección https:// (la contraseña no debe viajar sin cifrar)".into(),
            ));
        }
        self.url = url;
        self.user = self.user.trim().to_string();
        Ok(self)
    }
}

pub struct WebdavClient {
    account: WebdavAccount,
    http: reqwest::Client,
}

impl WebdavClient {
    pub fn new(account: WebdavAccount) -> Result<Self, CloudError> {
        let account = account.normalized()?;
        let http = reqwest::Client::builder()
            .user_agent(concat!("LibreTracks/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(std::time::Duration::from_secs(20))
            .build()
            .map_err(|e| CloudError::Network(e.to_string()))?;
        Ok(Self { account, http })
    }

    fn auth(&self) -> String {
        let raw = format!("{}:{}", self.account.user, self.account.password);
        format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(raw))
    }

    fn url_for(&self, path: &str) -> String {
        format!("{}/{}", self.account.url, path.trim_start_matches('/'))
    }

    fn folder_path(folder: RemoteFolder) -> String {
        format!("{}/{}", RemoteFolder::ROOT_NAME, folder.folder_name())
    }

    fn request(&self, method: &str, url: &str) -> Result<reqwest::RequestBuilder, CloudError> {
        let method = reqwest::Method::from_bytes(method.as_bytes())
            .map_err(|e| CloudError::Network(e.to_string()))?;
        Ok(self
            .http
            .request(method, url)
            .header(reqwest::header::AUTHORIZATION, self.auth()))
    }

    async fn check(&self, response: reqwest::Response) -> Result<reqwest::Response, CloudError> {
        let status = response.status();
        if status.is_success() || status.as_u16() == 207 {
            return Ok(response);
        }
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(CloudError::NotConnected);
        }
        let body = response.text().await.unwrap_or_default();
        Err(CloudError::Provider {
            provider: PROVIDER,
            status: status.as_u16(),
            body: body.chars().take(400).collect(),
        })
    }

    /// Crea `LibreTracks/` y su subcarpeta (si ya están, no pasa nada).
    async fn ensure_folder(&self, folder: RemoteFolder) -> Result<(), CloudError> {
        for path in [RemoteFolder::ROOT_NAME.to_string(), Self::folder_path(folder)] {
            let response = self
                .request("MKCOL", &self.url_for(&format!("{path}/")))?
                .send()
                .await
                .map_err(|e| CloudError::Network(e.to_string()))?;
            // 201 creada; 405 ya existe.
            if !(response.status().is_success() || response.status().as_u16() == 405) {
                self.check(response).await?;
            }
        }
        Ok(())
    }

    async fn propfind(&self, path: &str, depth: &str, body: &'static str) -> Result<String, CloudError> {
        let response = self
            .request("PROPFIND", &self.url_for(path))?
            .header("Depth", depth)
            .header(reqwest::header::CONTENT_TYPE, "application/xml; charset=utf-8")
            .body(body)
            .send()
            .await
            .map_err(|e| CloudError::Network(e.to_string()))?;
        self.check(response)
            .await?
            .text()
            .await
            .map_err(|e| CloudError::Network(e.to_string()))
    }

    /// Comprueba dirección, usuario y contraseña (para «Conectar»).
    pub async fn verify(&self) -> Result<(), CloudError> {
        self.propfind("", "0", PROPFIND_BASIC).await.map(|_| ())
    }

    /// El `href` (ruta en el servidor) de un archivo, como lo da PROPFIND, a una URL.
    fn href_url(&self, href: &str) -> String {
        if href.starts_with("http://") || href.starts_with("https://") {
            return href.to_string();
        }
        match url::Url::parse(&self.account.url) {
            Ok(base) => format!("{}://{}{}", base.scheme(), base.host_str().map(|h| match base.port() {
                Some(port) => format!("{h}:{port}"),
                None => h.to_string(),
            }).unwrap_or_default(), href),
            Err(_) => href.to_string(),
        }
    }
}

const PROPFIND_BASIC: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>"#;
const PROPFIND_QUOTA: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:quota-available-bytes/><d:quota-used-bytes/></d:prop></d:propfind>"#;

/// El texto de la primera etiqueta `name` (con cualquier prefijo de espacio de nombres).
fn tag<'a>(xml: &'a str, name: &str) -> Option<&'a str> {
    let lower = xml.to_ascii_lowercase();
    let mut from = 0;
    while let Some(rel) = lower[from..].find('<') {
        let start = from + rel;
        let end = lower[start..].find('>')? + start;
        let head = &lower[start + 1..end];
        let local = head.split_whitespace().next().unwrap_or("").rsplit(':').next().unwrap_or("");
        if !head.starts_with('/') && local.trim_end_matches('/') == name {
            if head.ends_with('/') {
                return Some("");
            }
            let close = lower[end..].find(&format!(":{name}>")).or_else(|| lower[end..].find(&format!("</{name}>")))?;
            let close_start = lower[..end + close].rfind("</")?;
            return Some(xml[end + 1..close_start].trim());
        }
        from = end + 1;
    }
    None
}

/// Cada `<response>` de un PROPFIND.
fn responses(xml: &str) -> Vec<&str> {
    let lower = xml.to_ascii_lowercase();
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(rel) = lower[from..].find(":response>").or_else(|| lower[from..].find("<response>")) {
        let open_end = from + rel + if lower[from + rel..].starts_with("<response>") { "<response>".len() } else { ":response>".len() };
        // ¿Era una apertura? (no «</x:response>»)
        let tag_start = lower[..open_end].rfind('<').unwrap_or(0);
        if lower[tag_start..].starts_with("</") {
            from = open_end;
            continue;
        }
        let close = lower[open_end..].find("response>").map(|c| open_end + c).unwrap_or(lower.len());
        let close_start = lower[..close].rfind("</").unwrap_or(close);
        out.push(&xml[open_end..close_start]);
        from = close;
    }
    out
}

fn decode_percent(text: &str) -> String {
    url::form_urlencoded::parse(format!("x={}", text.replace('+', "%2B")).as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_else(|| text.to_string())
}

pub(crate) fn parse_listing(xml: &str, extension: &str) -> Vec<RemoteFile> {
    let mut files: Vec<RemoteFile> = responses(xml)
        .into_iter()
        .filter_map(|response| {
            let href = tag(response, "href")?.to_string();
            if tag(response, "collection").is_some() {
                return None; // una carpeta
            }
            let name = decode_percent(href.trim_end_matches('/').rsplit('/').next()?);
            if !name.to_ascii_lowercase().ends_with(extension) {
                return None;
            }
            Some(RemoteFile {
                id: href,
                name,
                size_bytes: tag(response, "getcontentlength").and_then(|v| v.parse().ok()).unwrap_or(0),
                modified: tag(response, "getlastmodified").map(|v| {
                    httpdate_to_rfc3339(v).unwrap_or_else(|| v.to_string())
                }),
            })
        })
        .collect();
    files.sort_by(|a, b| b.modified.cmp(&a.modified));
    files
}

/// «Tue, 09 Dec 2026 10:00:00 GMT» -> «2026-12-09T10:00:00Z» (para ordenar).
fn httpdate_to_rfc3339(value: &str) -> Option<String> {
    let parts: Vec<&str> = value.split_whitespace().collect();
    if parts.len() < 5 {
        return None;
    }
    let months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    let month = months.iter().position(|m| parts[2].to_ascii_lowercase().starts_with(m))? + 1;
    Some(format!("{}-{:02}-{:0>2}T{}Z", parts[3], month, parts[1], parts[4]))
}

#[async_trait]
impl CloudStorage for WebdavClient {
    fn provider_name(&self) -> &'static str {
        PROVIDER
    }

    async fn list(&self, folder: RemoteFolder) -> Result<Vec<RemoteFile>, CloudError> {
        self.ensure_folder(folder).await?;
        let xml = self.propfind(&format!("{}/", Self::folder_path(folder)), "1", PROPFIND_BASIC).await?;
        Ok(parse_listing(&xml, folder.extension()))
    }

    async fn quota(&self) -> Result<Quota, CloudError> {
        let xml = self.propfind("", "0", PROPFIND_QUOTA).await.unwrap_or_default();
        let used = tag(&xml, "quota-used-bytes").and_then(|v| v.parse::<u64>().ok());
        let available = tag(&xml, "quota-available-bytes").and_then(|v| v.parse::<i64>().ok());
        Ok(Quota {
            used_bytes: used.unwrap_or(0),
            // Sin dato (o negativo: «sin límite») = sin techo conocido.
            limit_bytes: match (used, available) {
                (Some(used), Some(free)) if free >= 0 => Some(used + free as u64),
                _ => None,
            },
        })
    }

    async fn upload(
        &self,
        folder: RemoteFolder,
        local_path: &Path,
        remote_name: &str,
        progress: &ProgressFn,
        cancelled: &CancelFn,
    ) -> Result<RemoteFile, CloudError> {
        self.ensure_folder(folder).await?;
        let total = tokio::fs::metadata(local_path).await?.len();
        let file = tokio::fs::File::open(local_path).await?;
        let encoded: String = url::form_urlencoded::byte_serialize(remote_name.as_bytes())
            .collect::<String>()
            .replace('+', "%20");
        let target = self.url_for(&format!("{}/{encoded}", Self::folder_path(folder)));
        // Se lee por partes; el avance se avisa (y la cancelación se mira) cada 200 ms.
        let sent = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (counter, stop_stream) = (sent.clone(), stop.clone());
        let stream = tokio_util::io::ReaderStream::with_capacity(file, 1 << 20).map(move |chunk| {
            if stop_stream.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(std::io::Error::other("cancelled"));
            }
            if let Ok(bytes) = &chunk {
                counter.fetch_add(bytes.len() as u64, std::sync::atomic::Ordering::Relaxed);
            }
            chunk
        });
        let send = self
            .request("PUT", &target)?
            .header(reqwest::header::CONTENT_LENGTH, total)
            .body(reqwest::Body::wrap_stream(stream))
            .send();
        tokio::pin!(send);
        let result = loop {
            tokio::select! {
                result = &mut send => break result,
                _ = tokio::time::sleep(std::time::Duration::from_millis(200)) => {
                    progress(sent.load(std::sync::atomic::Ordering::Relaxed), total);
                    if cancelled() {
                        stop.store(true, std::sync::atomic::Ordering::Relaxed);
                    }
                }
            }
        };
        if stop.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(CloudError::Cancelled);
        }
        let response = result.map_err(|e| CloudError::Network(e.to_string()))?;
        self.check(response).await?;
        progress(total, total);
        let href = url::Url::parse(&target).map(|u| u.path().to_string()).unwrap_or(target.clone());
        Ok(RemoteFile {
            id: href,
            name: remote_name.to_string(),
            size_bytes: total,
            modified: None,
        })
    }

    async fn download(
        &self,
        file_id: &str,
        dest_path: &Path,
        progress: &ProgressFn,
        cancelled: &CancelFn,
    ) -> Result<(), CloudError> {
        let response = self
            .request("GET", &self.href_url(file_id))?
            .send()
            .await
            .map_err(|e| CloudError::Network(e.to_string()))?;
        let response = self.check(response).await?;
        let total = response.content_length().unwrap_or(0);
        let part = dest_path.with_extension("part");
        let mut out = tokio::fs::File::create(&part).await?;
        let mut stream = response.bytes_stream();
        let mut done = 0u64;
        while let Some(chunk) = stream.next().await {
            if cancelled() {
                drop(out);
                let _ = tokio::fs::remove_file(&part).await;
                return Err(CloudError::Cancelled);
            }
            let chunk = chunk.map_err(|e| CloudError::Network(e.to_string()))?;
            out.write_all(&chunk).await?;
            done += chunk.len() as u64;
            progress(done, total.max(done));
        }
        out.flush().await?;
        drop(out);
        tokio::fs::rename(&part, dest_path).await?;
        Ok(())
    }

    async fn delete(&self, file_id: &str) -> Result<(), CloudError> {
        let response = self
            .request("DELETE", &self.href_url(file_id))?
            .send()
            .await
            .map_err(|e| CloudError::Network(e.to_string()))?;
        self.check(response).await.map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SYNOLOGY_LISTING: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
<D:response><D:href>/musica/LibreTracks/Songs/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype><D:getlastmodified>Tue, 09 Dec 2026 10:00:00 GMT</D:getlastmodified></D:prop></D:propstat></D:response>
<D:response><D:href>/musica/LibreTracks/Songs/Al%20Rey.ltpkg</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>123456</D:getcontentlength><D:getlastmodified>Tue, 09 Dec 2026 10:05:00 GMT</D:getlastmodified></D:prop></D:propstat></D:response>
<D:response><D:href>/musica/LibreTracks/Songs/Gracia%20Sublime.ltpkg</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>99</D:getcontentlength><D:getlastmodified>Wed, 10 Dec 2026 08:00:00 GMT</D:getlastmodified></D:prop></D:propstat></D:response>
<D:response><D:href>/musica/LibreTracks/Songs/notas.txt</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>5</D:getcontentlength></D:prop></D:propstat></D:response>
</D:multistatus>"#;

    #[test]
    fn lists_the_packages_newest_first() {
        let files = parse_listing(SYNOLOGY_LISTING, ".ltpkg");
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].name, "Gracia Sublime.ltpkg");
        assert_eq!(files[1].name, "Al Rey.ltpkg");
        assert_eq!(files[1].size_bytes, 123456);
        assert_eq!(files[1].id, "/musica/LibreTracks/Songs/Al%20Rey.ltpkg");
        assert_eq!(files[1].modified.as_deref(), Some("2026-12-09T10:05:00Z"));
    }

    #[test]
    fn reads_tags_with_any_prefix() {
        let xml = "<d:prop><d:quota-used-bytes>10</d:quota-used-bytes><lp1:quota-available-bytes>90</lp1:quota-available-bytes></d:prop>";
        assert_eq!(tag(xml, "quota-used-bytes"), Some("10"));
        assert_eq!(tag(xml, "quota-available-bytes"), Some("90"));
    }

    #[test]
    fn only_https_addresses() {
        let account = |url: &str| WebdavAccount { url: url.into(), user: "u".into(), password: "p".into() };
        assert!(account("http://nas.local:5005").normalized().is_err());
        assert_eq!(account("https://nas.example.com:5006/musica/").normalized().unwrap().url, "https://nas.example.com:5006/musica");
    }

    #[test]
    fn file_ids_become_urls_on_the_same_server() {
        let client = WebdavClient::new(WebdavAccount { url: "https://nas.example.com:5006/musica".into(), user: "u".into(), password: "p".into() }).unwrap();
        assert_eq!(client.href_url("/musica/LibreTracks/Songs/a.ltpkg"), "https://nas.example.com:5006/musica/LibreTracks/Songs/a.ltpkg");
    }
}
