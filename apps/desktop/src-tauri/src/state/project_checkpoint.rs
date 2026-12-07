//! «¿Guardar los cambios?» al cerrar (en vez de dar por buenos los guardados
//! automáticos).
//!
//! Al abrir un proyecto y en cada guardado del usuario (Guardar, Guardar como,
//! «Guardar» al cerrar) se toma una foto en memoria de sus archivos: la sesión
//! (`*.ltsession`) y la automatización. El autoguardado sigue escribiendo a
//! disco (por si se va la luz), pero si al cerrar el usuario elige «No
//! guardar», los archivos vuelven a la foto (sesión, automatización, biblioteca,
//! letras: los `.ltsession`, `.ltautomation` y `.json` de la carpeta del proyecto) y se borra el audio que entró al
//! proyecto después y que la foto no usa: el proyecto queda como se guardó por
//! última vez.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use super::DesktopSession;
#[cfg(test)]
use crate::audio::automation::automation_file_path;

#[derive(Debug, Clone)]
pub struct ProjectCheckpoint {
    song_dir: PathBuf,
    /// Archivo → contenido en la foto (None: no existía).
    files: Vec<(PathBuf, Option<Vec<u8>>)>,
    taken_at: SystemTime,
    /// `project_revision` al tomarla: si no cambió, no hay nada que preguntar.
    revision: u64,
}

/// Los archivos del proyecto que se reescriben al guardar o editar (no el audio).
const PROJECT_FILE_EXTENSIONS: [&str; 3] = ["ltsession", "ltautomation", "json"];

fn session_files(song_dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(song_dir)
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok().map(|entry| entry.path()))
                .filter(|path| {
                    path.is_file()
                        && path
                            .extension()
                            .and_then(|ext| ext.to_str())
                            .is_some_and(|ext| {
                                PROJECT_FILE_EXTENSIONS.iter().any(|known| ext.eq_ignore_ascii_case(known))
                            })
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    files.dedup();
    files
}

impl ProjectCheckpoint {
    pub fn take(song_dir: &Path, revision: u64) -> Self {
        let files = session_files(song_dir)
            .into_iter()
            .map(|path| {
                let bytes = fs::read(&path).ok();
                (path, bytes)
            })
            .collect();
        Self {
            song_dir: song_dir.to_path_buf(),
            files,
            taken_at: SystemTime::now(),
            revision,
        }
    }

    /// Devuelve los archivos de la sesión a la foto y quita el audio nuevo que
    /// ella no usa. Mejor esfuerzo en el borrado: un archivo que no se puede
    /// quitar no impide cerrar.
    pub fn restore(&self) -> std::io::Result<()> {
        for (path, bytes) in &self.files {
            match bytes {
                Some(bytes) => libretracks_project::write_file_atomically(path, bytes)?,
                None => {
                    if path.exists() {
                        fs::remove_file(path)?;
                    }
                }
            }
        }
        // Archivos del proyecto que aparecieron después (la automatización, la
        // biblioteca o las letras del primer cambio): fuera.
        for path in session_files(&self.song_dir) {
            if !self.files.iter().any(|(known, _)| known == &path) {
                let _ = fs::remove_file(&path);
            }
        }
        self.remove_new_audio();
        Ok(())
    }

    fn remove_new_audio(&self) {
        let referenced: Vec<String> = self
            .files
            .iter()
            .filter_map(|(_, bytes)| bytes.as_ref())
            .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
            .collect();
        let audio_dir = self.song_dir.join("audio");
        let Ok(entries) = fs::read_dir(&audio_dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let newer = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .is_ok_and(|modified| modified > self.taken_at);
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            // Solo el audio que entró después de la foto y que la foto no nombra.
            let used = referenced.iter().any(|text| text.contains(name));
            if newer && !used {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

impl DesktopSession {
    /// Foto del proyecto tal como está en disco (al abrirlo o al guardarlo el usuario).
    pub fn take_project_checkpoint(&mut self) {
        self.discarded_changes = false;
        self.project_checkpoint = self
            .song_dir
            .as_ref()
            .map(|song_dir| ProjectCheckpoint::take(song_dir, self.project_revision));
    }

    /// ¿Cambió algo desde la última vez que el usuario guardó (o abrió)?
    pub fn has_unsaved_project_changes(&self) -> bool {
        if self.engine.song().is_none() || self.song_dir.is_none() {
            return false;
        }
        match &self.project_checkpoint {
            Some(checkpoint) => {
                checkpoint.revision != self.project_revision
                    || Some(&checkpoint.song_dir) != self.song_dir.as_ref()
            }
            None => true,
        }
    }

    /// «No guardar»: el proyecto vuelve a como se guardó por última vez, y nada
    /// más se escribe hasta cerrar (ni el guardado de la salida).
    pub fn discard_project_changes(&mut self) -> std::io::Result<()> {
        if let Some(checkpoint) = &self.project_checkpoint {
            if Some(&checkpoint.song_dir) == self.song_dir.as_ref() {
                checkpoint.restore()?;
            }
        }
        self.discarded_changes = true;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_brings_back_the_saved_files_and_drops_new_audio() {
        let dir = tempfile::tempdir().expect("temp dir");
        let song_dir = dir.path();
        fs::create_dir_all(song_dir.join("audio")).unwrap();
        let session = song_dir.join("Concierto.ltsession");
        fs::write(&session, br#"{"clips":["audio/bateria.wav"]}"#).unwrap();
        fs::write(song_dir.join("audio/bateria.wav"), b"old").unwrap();
        fs::write(song_dir.join("library.json"), b"[1]").unwrap();
        let checkpoint = ProjectCheckpoint::take(song_dir, 3);

        std::thread::sleep(std::time::Duration::from_millis(20));
        // Lo que escribió el autoguardado después: sesión y biblioteca cambiadas,
        // automatización nueva, audio importado.
        fs::write(&session, br#"{"clips":["audio/bateria.wav","audio/nuevo.wav"]}"#).unwrap();
        let automation = automation_file_path(song_dir);
        fs::create_dir_all(automation.parent().unwrap()).unwrap();
        fs::write(&automation, b"{}").unwrap();
        fs::write(song_dir.join("audio/nuevo.wav"), b"new").unwrap();
        fs::write(song_dir.join("library.json"), b"[1,2]").unwrap();

        checkpoint.restore().expect("restore");
        assert_eq!(fs::read(&session).unwrap(), br#"{"clips":["audio/bateria.wav"]}"#);
        assert!(!automation.exists());
        assert_eq!(fs::read(song_dir.join("library.json")).unwrap(), b"[1]");
        assert!(song_dir.join("audio/bateria.wav").exists());
        assert!(!song_dir.join("audio/nuevo.wav").exists());
    }
}
