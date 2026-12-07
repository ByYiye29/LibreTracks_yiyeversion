//! «Analizar canción» con la IA del separador: el mismo análisis que va dentro
//! del paquete al separar una canción (Beat This! para pulsos y tiempos 1,
//! All-In-One para las partes; `structure.py` del separador). Sigue a una
//! banda sin click en las partes lentas y en las que cambian de velocidad,
//! donde el análisis de la música de LibreTracks pone un solo tempo.
//!
//! LibreTracks bota la mezcla (ya lo hace para el tempo sin click), la sube al
//! separador (`POST /api/v1/structure`), espera el resultado y lo convierte con
//! el mismo armado de marcas que el click (`analyze_detected_beats`). En Modal
//! la máquina puede estar apagada: la primera petición la enciende (1–2 min).

use std::io::Cursor;
use std::time::{Duration, Instant};

use serde::Deserialize;

/// A qué separador mandar la canción y qué pistas son la música.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeparatorTarget {
    pub url: String,
    #[serde(default)]
    pub token: Option<String>,
    /// Lo que se sube: la música sin click ni guía.
    #[serde(default)]
    pub track_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ServerSection {
    #[serde(rename = "startSeconds")]
    pub start_seconds: f64,
    pub kind: String,
    #[serde(default)]
    pub variant: Option<u8>,
}

/// Lo que devuelve el separador (los campos que usa LibreTracks).
#[derive(Debug, Clone, Deserialize)]
pub struct ServerStructure {
    #[serde(default)]
    pub beats: Vec<f64>,
    #[serde(default)]
    pub downbeats: Vec<f64>,
    #[serde(default)]
    pub base_signature: Option<String>,
    #[serde(default)]
    pub section_markers: Vec<ServerSection>,
}

impl ServerStructure {
    /// El denominador del compás principal (8 en un 6/8): la unidad de sus pulsos.
    pub fn beat_unit(&self) -> Option<u32> {
        self.base_signature
            .as_deref()
            .and_then(|signature| signature.split_once('/'))
            .and_then(|(_, unit)| unit.trim().parse().ok())
    }
}

#[derive(Debug)]
pub enum AiError {
    Cancelled,
    Failed(String),
}

const WAKE_LIMIT: Duration = Duration::from_secs(5 * 60);
const REQUEST_LIMIT: Duration = Duration::from_secs(160);
const UPLOAD_LIMIT: Duration = Duration::from_secs(15 * 60);
const ANALYSIS_LIMIT: Duration = Duration::from_secs(25 * 60);
const POLL_EVERY: Duration = Duration::from_secs(2);

/// La mezcla como WAV de 16 bits (la mitad que en float: se sube más rápido).
fn wav_bytes(samples: &[f32], rate: u32) -> Result<Vec<u8>, String> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut cursor = Cursor::new(Vec::with_capacity(samples.len() * 2 + 64));
    {
        let mut writer = hound::WavWriter::new(&mut cursor, spec).map_err(|e| e.to_string())?;
        for sample in samples {
            let value = (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16;
            writer.write_sample(value).map_err(|e| e.to_string())?;
        }
        writer.finalize().map_err(|e| e.to_string())?;
    }
    Ok(cursor.into_inner())
}

fn multipart(boundary: &str, file_name: &str, bytes: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(bytes.len() + 256);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{file_name}\"\r\nContent-Type: audio/wav\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// El mensaje del separador (`{"detail": "..."}`) o el estado HTTP.
async fn server_error(response: reqwest::Response) -> String {
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let detail = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|value| value.get("detail").and_then(|d| d.as_str()).map(str::to_owned));
    match status.as_u16() {
        401 | 403 => "La clave del separador no es válida".to_string(),
        429 => "Demasiados intentos con una clave equivocada: espera un minuto".to_string(),
        _ => detail.unwrap_or_else(|| format!("El separador respondió {status}")),
    }
}

/// Sube la mezcla al separador y devuelve su análisis. `progress(fracción, etapa)`
/// devuelve false para cancelar; etapas: `wake` (encendiendo), `upload`, `server`.
pub fn analyze_on_separator(
    target: &SeparatorTarget,
    samples: &[f32],
    rate: u32,
    progress: &mut dyn FnMut(f64, &'static str) -> bool,
) -> Result<ServerStructure, AiError> {
    let base = target.url.trim().trim_end_matches('/').to_string();
    if reqwest::Url::parse(&base).is_err() {
        return Err(AiError::Failed("La dirección del separador no es válida".into()));
    }
    let token = target.token.clone().filter(|t| !t.trim().is_empty());
    let wav = wav_bytes(samples, rate).map_err(AiError::Failed)?;
    tauri::async_runtime::block_on(async move {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| AiError::Failed(e.to_string()))?;
        let auth = |request: reqwest::RequestBuilder| match &token {
            Some(token) => request.bearer_auth(token.trim()),
            None => request,
        };

        // 1. Encenderlo (Modal) o comprobar que responde.
        let started = Instant::now();
        loop {
            if !progress(0.0, "wake") {
                return Err(AiError::Cancelled);
            }
            let attempt = auth(client.get(format!("{base}/api/v1/info")))
                .timeout(REQUEST_LIMIT)
                .send()
                .await;
            match attempt {
                Ok(response) if response.status().is_success() => break,
                Ok(response) if response.status().is_server_error() => {}
                Ok(response) => return Err(AiError::Failed(server_error(response).await)),
                Err(_) => {}
            }
            if started.elapsed() > WAKE_LIMIT {
                return Err(AiError::Failed("El separador no responde".into()));
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }

        // 2. Subir la mezcla.
        if !progress(0.05, "upload") {
            return Err(AiError::Cancelled);
        }
        let boundary = format!("libretracks{}", std::process::id());
        let response = auth(client.post(format!("{base}/api/v1/structure")))
            .header(
                reqwest::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(multipart(&boundary, "cancion.wav", &wav))
            .timeout(UPLOAD_LIMIT)
            .send()
            .await
            .map_err(|e| AiError::Failed(format!("No se pudo subir la canción al separador: {e}")))?;
        if !response.status().is_success() {
            return Err(AiError::Failed(server_error(response).await));
        }
        let created: serde_json::Value = response
            .json()
            .await
            .map_err(|e| AiError::Failed(e.to_string()))?;
        let id = created
            .get("id")
            .and_then(|id| id.as_str())
            .ok_or_else(|| AiError::Failed("El separador no devolvió el análisis".into()))?
            .to_string();

        // 3. Esperar el resultado.
        let started = Instant::now();
        loop {
            tokio::time::sleep(POLL_EVERY).await;
            let response = match auth(client.get(format!("{base}/api/v1/structure/{id}")))
                .timeout(REQUEST_LIMIT)
                .send()
                .await
            {
                Ok(response) if response.status().is_success() => response,
                Ok(response) if response.status().as_u16() == 404 => {
                    return Err(AiError::Failed(
                        "El separador se reinició y perdió el análisis: vuelve a analizar".into(),
                    ))
                }
                Ok(response) => return Err(AiError::Failed(server_error(response).await)),
                Err(_) if started.elapsed() < ANALYSIS_LIMIT => continue,
                Err(e) => return Err(AiError::Failed(e.to_string())),
            };
            let meta: serde_json::Value = response
                .json()
                .await
                .map_err(|e| AiError::Failed(e.to_string()))?;
            let fraction = meta.get("progress").and_then(|p| p.as_f64()).unwrap_or(0.0);
            if !progress(0.1 + 0.9 * fraction.clamp(0.0, 1.0), "server") {
                return Err(AiError::Cancelled);
            }
            match meta.get("status").and_then(|s| s.as_str()) {
                Some("done") => {
                    let result = meta
                        .get("result")
                        .cloned()
                        .ok_or_else(|| AiError::Failed("El separador no devolvió el análisis".into()))?;
                    return serde_json::from_value(result).map_err(|e| AiError::Failed(e.to_string()));
                }
                Some("error") => {
                    let error = meta
                        .get("error")
                        .and_then(|e| e.as_str())
                        .unwrap_or("El análisis falló en el separador");
                    return Err(AiError::Failed(error.to_string()));
                }
                _ => {}
            }
            if started.elapsed() > ANALYSIS_LIMIT {
                return Err(AiError::Failed("El análisis tardó demasiado en el separador".into()));
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_beat_unit_and_sections() {
        let structure: ServerStructure = serde_json::from_str(
            r#"{"beats":[0.5,0.93],"downbeats":[0.5],"base_signature":"6/8",
                "section_markers":[{"id":"x","name":"Verso 1","startSeconds":12.5,"digit":null,"kind":"verse","variant":1}],
                "tempo_markers":[],"key":"G"}"#,
        )
        .expect("parse");
        assert_eq!(structure.beat_unit(), Some(8));
        assert_eq!(structure.section_markers[0].kind, "verse");
        assert_eq!(structure.section_markers[0].variant, Some(1));
    }

    #[test]
    fn the_upload_is_a_wav_inside_a_multipart_body() {
        let wav = wav_bytes(&[0.0, 0.5, -0.5], 48_000).expect("wav");
        assert_eq!(&wav[..4], b"RIFF");
        let body = multipart("b", "cancion.wav", &wav);
        let text = String::from_utf8_lossy(&body);
        assert!(text.starts_with("--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"cancion.wav\""));
        assert!(text.ends_with("\r\n--b--\r\n"));
    }
}
