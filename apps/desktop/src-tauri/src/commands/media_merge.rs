//! «Unir video y audio»: un video (de YouTube o de donde sea) con el audio que se
//! editó aparte en un DAW, en un solo MP4 listo para proyectar o compartir.
//!
//! Lo hace ffmpeg (el mismo que se baja para descargar video de YouTube). La imagen
//! se copia tal cual (sin recomprimir: ni pierde calidad ni tarda); el audio se pasa
//! a AAC de 320 kbps, que es lo que lee cualquier reproductor. El resultado dura lo
//! que el video: si el audio es más corto, se completa con silencio.
//!
//! - `replace`: el audio del video se cambia por el nuevo (lo normal tras editarlo).
//! - `mix`: el nuevo se suma al que ya tenía el video.
//! - `offset_seconds`: corre el audio nuevo para que coincida con la imagen
//!   (positivo = empieza más tarde; negativo = se le recorta el principio).

use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

const PROGRESS_EVENT: &str = "media:merge-progress";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeProgress {
    /// 0..100, o -1 si aún no se sabe.
    pub percent: f64,
}

/// Segundos de `Duration: 00:03:21.45` en la salida de ffmpeg.
pub(crate) fn parse_duration(text: &str) -> Option<f64> {
    let rest = text.split("Duration:").nth(1)?.trim();
    let stamp = rest.split(',').next()?.trim();
    let mut parts = stamp.split(':');
    let h: f64 = parts.next()?.parse().ok()?;
    let m: f64 = parts.next()?.parse().ok()?;
    let s: f64 = parts.next()?.parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

/// Argumentos de ffmpeg para unir `video` y `audio` en `output`.
pub(crate) fn merge_args(video: &str, audio: &str, output: &str, offset_seconds: f64, mix: bool) -> Vec<String> {
    let mut args: Vec<String> = ["-y", "-hide_banner", "-nostats", "-progress", "pipe:1", "-i", video]
        .iter()
        .map(|s| s.to_string())
        .collect();
    if offset_seconds > 0.0005 {
        args.extend(["-itsoffset".into(), format!("{offset_seconds:.3}")]);
    } else if offset_seconds < -0.0005 {
        args.extend(["-ss".into(), format!("{:.3}", -offset_seconds)]);
    }
    args.extend(["-i".into(), audio.to_string()]);
    if mix {
        args.extend(
            [
                "-filter_complex",
                "[0:a:0][1:a:0]amix=inputs=2:duration=first:normalize=0[a]",
                "-map",
                "0:v:0",
                "-map",
                "[a]",
            ]
            .iter()
            .map(|s| s.to_string()),
        );
    } else {
        // apad + -shortest: el resultado dura lo que el video (silencio si el audio es corto).
        args.extend(
            ["-map", "0:v:0", "-map", "1:a:0", "-af", "apad", "-shortest"]
                .iter()
                .map(|s| s.to_string()),
        );
    }
    args.extend(
        ["-c:v", "copy", "-c:a", "aac", "-b:a", "320k", "-movflags", "+faststart", output]
            .iter()
            .map(|s| s.to_string()),
    );
    args
}

/// `«video» (audio nuevo).mp4` en `dir`, sin pisar uno que ya exista.
pub(crate) fn output_path(dir: &Path, video: &Path) -> PathBuf {
    let stem = video
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "video".to_string());
    let mut candidate = dir.join(format!("{stem} (audio nuevo).mp4"));
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem} (audio nuevo {n}).mp4"));
        n += 1;
    }
    candidate
}

fn no_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// Une `video` y `audio` y guarda el MP4 en la carpeta `dir`. Devuelve la ruta.
#[tauri::command]
pub async fn media_merge_video_audio(
    app: AppHandle,
    video: String,
    audio: String,
    dir: String,
    offset_seconds: f64,
    mode: String,
) -> Result<String, String> {
    let ffmpeg = crate::commands::youtube::ffmpeg_tool(&app)?;
    let video_path = PathBuf::from(&video);
    if !video_path.is_file() {
        return Err("the video file does not exist".to_string());
    }
    if !Path::new(&audio).is_file() {
        return Err("the audio file does not exist".to_string());
    }
    let out_dir = PathBuf::from(&dir);
    if !out_dir.is_dir() {
        return Err("the destination folder does not exist".to_string());
    }
    let output = output_path(&out_dir, &video_path);
    let mix = mode == "mix";
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        // Duración del video, para el porcentaje.
        let mut probe = Command::new(&ffmpeg);
        no_window(&mut probe);
        let info = probe
            .args(["-hide_banner", "-i", &video])
            .output()
            .map_err(|e| format!("could not start ffmpeg: {e}"))?;
        let total = parse_duration(&String::from_utf8_lossy(&info.stderr)).unwrap_or(0.0);

        let mut command = Command::new(&ffmpeg);
        no_window(&mut command);
        let out_str = output.to_string_lossy().into_owned();
        let mut child = command
            .args(merge_args(&video, &audio, &out_str, offset_seconds, mix))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("could not start ffmpeg: {e}"))?;
        let stdout = child.stdout.take().ok_or("no output from ffmpeg")?;
        let stderr = child.stderr.take();
        let err_thread = std::thread::spawn(move || {
            let mut text = String::new();
            if let Some(mut err) = stderr {
                let _ = std::io::Read::read_to_string(&mut err, &mut text);
            }
            text
        });
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.trim().parse::<f64>().ok()) {
                let percent = if total > 0.0 { (us / 1e6 / total * 100.0).clamp(0.0, 100.0) } else { -1.0 };
                let _ = app.emit(PROGRESS_EVENT, MergeProgress { percent });
            }
        }
        let status = child.wait().map_err(|e| e.to_string())?;
        let err_text = err_thread.join().unwrap_or_default();
        if !status.success() {
            let _ = std::fs::remove_file(&output);
            let last = err_text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("");
            if mix && err_text.contains("matches no streams") {
                return Err("the video has no audio to mix with: choose «replace»".to_string());
            }
            return Err(format!("ffmpeg failed: {last}"));
        }
        let _ = app.emit(PROGRESS_EVENT, MergeProgress { percent: 100.0 });
        Ok(out_str)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_duration_ffmpeg_prints() {
        let text = "Input #0, mov,mp4\n  Duration: 00:03:21.45, start: 0.000000, bitrate: 1500 kb/s";
        assert!((parse_duration(text).unwrap() - 201.45).abs() < 1e-9);
        assert!(parse_duration("nothing").is_none());
    }

    #[test]
    fn replaces_or_mixes_and_moves_the_new_audio() {
        let args = merge_args("v.mp4", "a.wav", "o.mp4", 0.25, false);
        let joined = args.join(" ");
        assert!(joined.contains("-itsoffset 0.250 -i a.wav"));
        assert!(joined.contains("-map 0:v:0 -map 1:a:0 -af apad -shortest"));
        assert!(joined.contains("-c:v copy -c:a aac -b:a 320k"));
        let mix = merge_args("v.mp4", "a.wav", "o.mp4", -1.5, true).join(" ");
        assert!(mix.contains("-ss 1.500 -i a.wav"));
        assert!(mix.contains("amix=inputs=2"));
    }

    #[test]
    fn never_overwrites_an_earlier_result() {
        let dir = std::env::temp_dir().join(format!("lt-merge-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = output_path(&dir, Path::new("/x/Canción.mp4"));
        assert!(first.ends_with("Canción (audio nuevo).mp4"));
        std::fs::write(&first, b"x").unwrap();
        assert!(output_path(&dir, Path::new("/x/Canción.mp4")).ends_with("Canción (audio nuevo 2).mp4"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
