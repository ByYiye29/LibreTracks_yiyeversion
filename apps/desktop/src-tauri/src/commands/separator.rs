//! "Separar canción en pistas": descarga el paquete que genera el separador de
//! secuencias (servicio HTTP externo, ver `features/transport/separator`).
//!
//! El separador entrega la canción ya dividida como un `.ltpkg` con el audio
//! dentro. Este comando lo baja a la misma carpeta temporal que usa la nube y
//! devuelve la ruta; el frontend la importa con el flujo de siempre
//! (`handleImportSongClick`) y después la borra con `cloud_discard_staged`. Así
//! no existe un segundo importador que se aleje del primero.

use std::{fs, io::Write, path::PathBuf};

use futures_util::StreamExt;
use tauri::{AppHandle, Manager};

/// Margen que se deja libre en disco además del propio paquete.
const SPACE_HEADROOM: u64 = 64 * 1024 * 1024;

fn staging_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("no cache directory available: {e}"))?
        .join("cloud-staging");
    fs::create_dir_all(&dir).map_err(|e| format!("could not create the staging directory: {e}"))?;
    Ok(dir)
}

/// Nombre de archivo seguro y siempre con extensión `.ltpkg`.
fn package_file_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .take(120)
        .collect();
    let cleaned = cleaned.trim().trim_matches('.');
    let stem = cleaned.strip_suffix(".ltpkg").unwrap_or(cleaned).trim();
    let stem = if stem.is_empty() { "separacion" } else { stem };
    format!("{stem}.ltpkg")
}

/// Baja el `.ltpkg` de una separación terminada y devuelve la ruta local.
///
/// `url` es la del separador (`…/api/v1/jobs/{id}/libretracks.ltpkg`); solo se
/// aceptan `http` y `https`. `token` es el `STEM_API_TOKEN` del separador, si
/// se arrancó con uno.
#[tauri::command]
pub async fn separator_download_package(
    app: AppHandle,
    url: String,
    file_name: String,
    token: Option<String>,
) -> Result<String, String> {
    let parsed = reqwest::Url::parse(&url).map_err(|e| format!("invalid separator URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("the separator URL must use http or https".to_string());
    }
    let dest = staging_dir(&app)?.join(package_file_name(&file_name));
    let part = dest.with_extension("ltpkg.part");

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
    if let Some(size) = response.content_length().filter(|size| *size > 0) {
        libretracks_project::ensure_free_space(&dest, size, SPACE_HEADROOM)
            .map_err(|error| error.to_string())?;
    }

    let result = async {
        let mut file = fs::File::create(&part)
            .map_err(|e| format!("could not create the package file: {e}"))?;
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("download interrupted: {e}"))?;
            file.write_all(&chunk)
                .map_err(|e| format!("could not write the package: {e}"))?;
        }
        file.flush()
            .map_err(|e| format!("could not write the package: {e}"))?;
        drop(file);
        fs::rename(&part, &dest).map_err(|e| format!("could not finish the package: {e}"))
    }
    .await;
    if let Err(error) = result {
        let _ = fs::remove_file(&part);
        return Err(error);
    }
    Ok(dest.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::package_file_name;

    #[test]
    fn the_file_name_is_safe_and_always_a_package() {
        assert_eq!(
            package_file_name("Grande es tu fidelidad"),
            "Grande es tu fidelidad.ltpkg"
        );
        assert_eq!(package_file_name("canción.ltpkg"), "canción.ltpkg");
        assert_eq!(package_file_name("../../etc/passwd"), "etcpasswd.ltpkg");
        assert_eq!(package_file_name("  "), "separacion.ltpkg");
        assert_eq!(package_file_name("a:b*c?"), "abc.ltpkg");
    }
}
