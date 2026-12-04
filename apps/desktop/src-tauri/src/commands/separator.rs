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

/// Lo más que puede pesar un anuncio (unos segundos de WAV): más es un error.
const MAX_VOICE_CUE_BYTES: u64 = 20 * 1024 * 1024;

/// «Crear anuncio personalizado IA»: baja el WAV que creó el separador (la voz
/// guía clonada, con su tono y volumen) a la carpeta de anuncios personalizados
/// como `ia_<texto>.wav` y devuelve cómo queda en los menús. Si ya había uno con
/// el mismo texto, lo reemplaza (es el mismo anuncio, hecho de nuevo).
#[tauri::command]
pub async fn separator_save_ai_voice_cue(
    app: AppHandle,
    url: String,
    token: Option<String>,
    text: String,
) -> Result<crate::commands::settings::CustomVoiceCueSummary, String> {
    use libretracks_core::custom_cues::{ai_cue_name, custom_cue_label};

    let name = ai_cue_name(&text).ok_or("the announcement has no words")?;
    let parsed = reqwest::Url::parse(&url).map_err(|e| format!("invalid separator URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("the separator URL must use http or https".to_string());
    }
    let dir = crate::commands::settings::custom_cues_dir(&app).ok_or("no custom cues folder")?;
    let dest = dir.join(format!("{name}.wav"));
    let part = dir.join(format!(".{name}.wav.part"));

    let client = reqwest::Client::builder()
        .user_agent(format!("LibreTracks/{}", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(120))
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
    if response.content_length().is_some_and(|size| size > MAX_VOICE_CUE_BYTES) {
        return Err("the announcement is too large".to_string());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("download interrupted: {e}"))?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("the separator did not send a WAV".to_string());
    }
    fs::write(&part, &bytes).map_err(|e| format!("could not write the announcement: {e}"))?;
    if let Err(error) = fs::rename(&part, &dest) {
        let _ = fs::remove_file(&part);
        return Err(format!("could not save the announcement: {error}"));
    }
    Ok(crate::commands::settings::CustomVoiceCueSummary {
        label: custom_cue_label(&name),
        name,
        ai: true,
    })
}

/// Una pista elegida en la vista previa del separador: su clave (la del
/// separador, p. ej. `vocals`), su volumen y si entra silenciada.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeparatorTrackChoice {
    pub key: String,
    pub volume: f64,
    pub muted: bool,
}

/// Deja en el `.ltpkg` del separador solo las pistas elegidas en la vista
/// previa, con su volumen y su silencio, y quita el audio de las demás. Las
/// carpetas que se quedan vacías también se van. El paquete se reescribe en el
/// mismo sitio.
#[tauri::command(async)]
pub fn separator_filter_package(path: String, keep: Vec<SeparatorTrackChoice>) -> Result<(), String> {
    filter_package(std::path::Path::new(&path), &keep)
}

fn filter_package(path: &std::path::Path, keep: &[SeparatorTrackChoice]) -> Result<(), String> {
    use std::io::Read;

    let file = fs::File::open(path).map_err(|e| format!("could not open the package: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("not a package: {e}"))?;
    let mut manifest: serde_json::Value = {
        let mut entry = archive
            .by_name("manifest.json")
            .map_err(|e| format!("the package has no manifest: {e}"))?;
        let mut text = String::new();
        entry
            .read_to_string(&mut text)
            .map_err(|e| format!("could not read the manifest: {e}"))?;
        serde_json::from_str(&text).map_err(|e| format!("invalid manifest: {e}"))?
    };

    // La pista de un stem se llama `sep_<trabajo>_<clave>`.
    let choice_for = |track_id: &str| keep.iter().find(|choice| track_id.ends_with(&format!("_{}", choice.key)));
    let tracks = manifest["tracks"].as_array().cloned().unwrap_or_default();
    let mut kept_tracks: Vec<serde_json::Value> = Vec::new();
    for mut track in tracks.iter().cloned() {
        if track["kind"] == "folder" {
            continue;
        }
        let id = track["id"].as_str().unwrap_or_default().to_string();
        if let Some(choice) = choice_for(&id) {
            track["volume"] = serde_json::json!(choice.volume.clamp(0.0, 2.0));
            track["muted"] = serde_json::json!(choice.muted);
            kept_tracks.push(track);
        }
    }
    if kept_tracks.is_empty() {
        return Err("no track was chosen".to_string());
    }
    let used_folders: std::collections::HashSet<String> = kept_tracks
        .iter()
        .filter_map(|track| track["parentTrackId"].as_str().map(str::to_string))
        .collect();
    let mut tracks_out: Vec<serde_json::Value> = tracks
        .iter()
        .filter(|track| track["kind"] == "folder" && used_folders.contains(track["id"].as_str().unwrap_or_default()))
        .cloned()
        .collect();
    tracks_out.extend(kept_tracks.iter().cloned());
    let kept_ids: std::collections::HashSet<String> = kept_tracks
        .iter()
        .filter_map(|track| track["id"].as_str().map(str::to_string))
        .collect();
    let clips: Vec<serde_json::Value> = manifest["clips"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|clip| kept_ids.contains(clip["trackId"].as_str().unwrap_or_default()))
        .collect();
    let kept_files: std::collections::HashSet<String> = clips
        .iter()
        .filter_map(|clip| clip["filePath"].as_str())
        .filter_map(|file_path| file_path.rsplit('/').next().map(str::to_string))
        .collect();
    manifest["tracks"] = serde_json::Value::Array(tracks_out);
    manifest["clips"] = serde_json::Value::Array(clips);

    let tmp = path.with_extension("ltpkg.filtered");
    let result = (|| -> Result<(), String> {
        let out = fs::File::create(&tmp).map_err(|e| format!("could not write the package: {e}"))?;
        let mut writer = zip::ZipWriter::new(out);
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .large_file(true);
        let deflated =
            zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        writer
            .start_file("manifest.json", deflated)
            .map_err(|e| format!("could not write the package: {e}"))?;
        writer
            .write_all(
                serde_json::to_string_pretty(&manifest)
                    .map_err(|e| e.to_string())?
                    .as_bytes(),
            )
            .map_err(|e| format!("could not write the package: {e}"))?;
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).map_err(|e| e.to_string())?;
            let name = entry.name().to_string();
            let Some(file_name) = name.strip_prefix("audio/") else {
                continue;
            };
            if !kept_files.contains(file_name) {
                continue;
            }
            writer
                .start_file(name.as_str(), stored)
                .map_err(|e| format!("could not write the package: {e}"))?;
            std::io::copy(&mut entry, &mut writer).map_err(|e| format!("could not write the package: {e}"))?;
        }
        writer.finish().map_err(|e| format!("could not write the package: {e}"))?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    fs::rename(&tmp, path).map_err(|e| format!("could not finish the package: {e}"))
}

/// Nombre seguro para un archivo o carpeta dentro de la carpeta elegida.
pub(crate) fn safe_name(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .take(120)
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').trim();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned.to_string()
    }
}

/// `dir/name`, o `dir/name (2)`, `dir/name (3)`… si ya existe: nunca pisa nada.
pub(crate) fn unique_path(dir: &std::path::Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let path = std::path::Path::new(name);
    let stem = path.file_stem().and_then(|v| v.to_str()).unwrap_or(name);
    let ext = path.extension().and_then(|v| v.to_str());
    (2..)
        .map(|n| match ext {
            Some(ext) => dir.join(format!("{stem} ({n}).{ext}")),
            None => dir.join(format!("{stem} ({n})")),
        })
        .find(|candidate| !candidate.exists())
        .expect("a free name")
}

/// Guarda las pistas (el audio) de un `.ltpkg` del separador en una carpeta
/// nueva `folder_name` dentro de `dir`, la que eligió el usuario. Devuelve la
/// carpeta creada.
#[tauri::command(async)]
pub fn separator_extract_stems(path: String, dir: String, folder_name: String) -> Result<String, String> {
    extract_stems(std::path::Path::new(&path), std::path::Path::new(&dir), &folder_name)
        .map(|folder| folder.to_string_lossy().into_owned())
}

fn extract_stems(package: &std::path::Path, dir: &std::path::Path, folder_name: &str) -> Result<PathBuf, String> {
    if !dir.is_dir() {
        return Err("the chosen folder does not exist".to_string());
    }
    let file = fs::File::open(package).map_err(|e| format!("could not open the package: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("not a package: {e}"))?;
    let folder = unique_path(dir, &safe_name(folder_name, "Pistas"));
    fs::create_dir_all(&folder).map_err(|e| format!("could not create the folder: {e}"))?;
    let mut saved = 0;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|e| e.to_string())?;
        let Some(file_name) = entry.name().strip_prefix("audio/").map(str::to_string) else {
            continue;
        };
        let name = safe_name(file_name.rsplit('/').next().unwrap_or_default(), "");
        if name.is_empty() {
            continue;
        }
        let dest = unique_path(&folder, &name);
        let mut out = fs::File::create(&dest).map_err(|e| format!("could not save {name}: {e}"))?;
        std::io::copy(&mut entry, &mut out).map_err(|e| format!("could not save {name}: {e}"))?;
        saved += 1;
    }
    if saved == 0 {
        let _ = fs::remove_dir(&folder);
        return Err("the package has no audio".to_string());
    }
    Ok(folder)
}

#[cfg(test)]
mod tests {
    use super::{filter_package, package_file_name, SeparatorTrackChoice};
    use std::io::{Read, Write};

    fn write_package(path: &std::path::Path) {
        let file = std::fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("manifest.json", options).unwrap();
        let manifest = serde_json::json!({
            "songTitle": "Canción",
            "tracks": [
                {"id": "sep_j1_folder_vocals", "kind": "folder", "name": "Voces"},
                {"id": "sep_j1_vocals", "kind": "audio", "parentTrackId": "sep_j1_folder_vocals", "volume": 1.0, "muted": false},
                {"id": "sep_j1_folder_drums", "kind": "folder", "name": "Batería"},
                {"id": "sep_j1_kick", "kind": "audio", "parentTrackId": "sep_j1_folder_drums", "volume": 1.0, "muted": false}
            ],
            "clips": [
                {"id": "c1", "trackId": "sep_j1_vocals", "filePath": "separador-j1/Voz.wav"},
                {"id": "c2", "trackId": "sep_j1_kick", "filePath": "separador-j1/Bombo.wav"}
            ]
        });
        zip.write_all(manifest.to_string().as_bytes()).unwrap();
        zip.start_file("audio/Voz.wav", options).unwrap();
        zip.write_all(b"voz").unwrap();
        zip.start_file("audio/Bombo.wav", options).unwrap();
        zip.write_all(b"bombo").unwrap();
        zip.finish().unwrap();
    }

    #[test]
    fn filtering_keeps_only_the_chosen_tracks_with_their_mix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cancion.ltpkg");
        write_package(&path);
        filter_package(
            &path,
            &[SeparatorTrackChoice { key: "vocals".into(), volume: 0.5, muted: true }],
        )
        .unwrap();

        let mut archive = zip::ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();
        let mut text = String::new();
        archive.by_name("manifest.json").unwrap().read_to_string(&mut text).unwrap();
        let manifest: serde_json::Value = serde_json::from_str(&text).unwrap();
        let ids: Vec<&str> = manifest["tracks"].as_array().unwrap().iter().map(|t| t["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["sep_j1_folder_vocals", "sep_j1_vocals"]);
        assert_eq!(manifest["tracks"][1]["volume"], serde_json::json!(0.5));
        assert_eq!(manifest["tracks"][1]["muted"], serde_json::json!(true));
        assert_eq!(manifest["clips"].as_array().unwrap().len(), 1);
        assert!(archive.by_name("audio/Voz.wav").is_ok());
        assert!(archive.by_name("audio/Bombo.wav").is_err(), "el audio descartado no viaja");
    }

    #[test]
    fn choosing_nothing_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cancion.ltpkg");
        write_package(&path);
        assert!(filter_package(&path, &[]).is_err());
    }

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

    #[test]
    fn stems_are_saved_in_a_new_folder_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cancion.ltpkg");
        write_package(&path);
        let out = tempfile::tempdir().unwrap();
        let first = super::extract_stems(&path, out.path(), "Canción: en vivo").unwrap();
        assert_eq!(first.file_name().unwrap(), "Canción en vivo");
        assert_eq!(std::fs::read(first.join("Voz.wav")).unwrap(), b"voz");
        assert_eq!(std::fs::read(first.join("Bombo.wav")).unwrap(), b"bombo");
        let second = super::extract_stems(&path, out.path(), "Canción: en vivo").unwrap();
        assert_eq!(second.file_name().unwrap(), "Canción en vivo (2)");
    }

    #[test]
    fn unique_paths_keep_the_extension() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.wav"), b"").unwrap();
        assert_eq!(super::unique_path(dir.path(), "a.wav"), dir.path().join("a (2).wav"));
        assert_eq!(super::unique_path(dir.path(), "b.wav"), dir.path().join("b.wav"));
    }
}
