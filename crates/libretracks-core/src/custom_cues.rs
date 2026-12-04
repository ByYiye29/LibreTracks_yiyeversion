//! Anuncios personalizados de la voz guía: cualquier WAV que el usuario meta
//! en una carpeta de cues aparece como una instrucción nueva, con el nombre
//! del archivo («subir_intensidad_fuerte.wav» → «Subir intensidad fuerte»).
//!
//! Dos carpetas:
//!   - la del usuario (`custom-cues` en los datos de la app), que sobrevive a
//!     las actualizaciones y vale para cualquier idioma;
//!   - la de cues del idioma activo dentro del paquete de voces
//!     (`voices/<idioma>/cues`): ahí cuenta todo WAV cuyo nombre NO sea el de
//!     un cue de serie («build.wav» sigue siendo «Sube intensidad»).
//!
//! Con el mismo nombre en las dos, gana la del usuario. Una marca guarda solo
//! el nombre (`Marker::cue_name`); el motor recibe la lista de archivos.

use std::path::{Path, PathBuf};

use crate::model::MarkerKind;

/// Nombre de la carpeta del usuario dentro de los datos de la app.
pub const CUSTOM_CUES_DIR_NAME: &str = "custom-cues";

/// Los anuncios creados con IA («Crear anuncio personalizado IA», con la voz del
/// paquete) se guardan en la misma carpeta con este prefijo: así tienen su
/// propio menú («Guías personalizadas IA») y su texto no lo lleva.
pub const AI_CUE_PREFIX: &str = "ia_";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomCueFile {
    /// Identidad del anuncio: el nombre del archivo sin `.wav`.
    pub name: String,
    /// Cómo se enseña: el nombre con espacios y la primera letra en mayúscula.
    pub label: String,
    pub path: PathBuf,
    /// Creado con IA (nombre con `AI_CUE_PREFIX`).
    pub ai: bool,
}

/// Si el anuncio se creó con IA (su nombre empieza por `AI_CUE_PREFIX`).
pub fn is_ai_cue_name(name: &str) -> bool {
    name.len() > AI_CUE_PREFIX.len() && name.to_lowercase().starts_with(AI_CUE_PREFIX)
}

/// Nombre de archivo (sin `.wav`) para un anuncio IA a partir de lo que dice:
/// «¡Todos arriba!» → «ia_todos_arriba». Se conservan letras con acento y la ñ
/// (el texto del menú sale del nombre). `None` si no queda ninguna letra.
pub fn ai_cue_name(text: &str) -> Option<String> {
    let mut words: Vec<String> = Vec::new();
    let mut current = String::new();
    for c in text.chars().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() {
            current.push(c);
        } else if !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    let slug: String = words.join("_").chars().take(60).collect();
    let slug = slug.trim_matches('_');
    (!slug.is_empty()).then(|| format!("{AI_CUE_PREFIX}{slug}"))
}

/// «subir_intensidad-fuerte» → «Subir intensidad fuerte». El prefijo de los
/// anuncios IA no se enseña: «ia_todos_arriba» → «Todos arriba».
pub fn custom_cue_label(name: &str) -> String {
    let name = if is_ai_cue_name(name) { &name[AI_CUE_PREFIX.len()..] } else { name };
    let words: Vec<&str> = name
        .split(|c: char| c == '_' || c == '-' || c.is_whitespace())
        .filter(|word| !word.is_empty())
        .collect();
    let joined = words.join(" ");
    let mut chars = joined.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => name.to_string(),
    }
}

/// Si ese nombre es el de un cue de serie (su `MarkerKind` tiene grabación
/// propia): no es un anuncio personalizado.
fn is_builtin_cue_name(name: &str) -> bool {
    match serde_json::from_value::<MarkerKind>(serde_json::Value::String(name.to_string())) {
        Ok(MarkerKind::Custom | MarkerKind::CustomCue) | Err(_) => false,
        Ok(_) => true,
    }
}

fn wav_stem(path: &Path) -> Option<String> {
    let extension = path.extension()?.to_str()?;
    if !extension.eq_ignore_ascii_case("wav") {
        return None;
    }
    let stem = path.file_stem()?.to_str()?.trim();
    (!stem.is_empty() && !stem.starts_with('.')).then(|| stem.to_string())
}

fn scan_dir(dir: &Path, skip_builtin: bool, out: &mut Vec<CustomCueFile>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = wav_stem(&path) else {
            continue;
        };
        if skip_builtin && is_builtin_cue_name(&name) {
            continue;
        }
        if out.iter().any(|cue| cue.name == name) {
            continue;
        }
        out.push(CustomCueFile {
            label: custom_cue_label(&name),
            ai: is_ai_cue_name(&name),
            name,
            path,
        });
    }
}

/// Los anuncios personalizados disponibles, ordenados por nombre. `user_dir`
/// primero (gana con el mismo nombre); luego los WAV desconocidos de
/// `<voices_dir>/<lang>/cues`.
pub fn scan_custom_cues(
    user_dir: Option<&Path>,
    voices_dir: Option<&Path>,
    lang: &str,
) -> Vec<CustomCueFile> {
    let mut cues = Vec::new();
    if let Some(dir) = user_dir {
        scan_dir(dir, false, &mut cues);
    }
    if let Some(voices) = voices_dir {
        if !lang.trim().is_empty() {
            scan_dir(&voices.join(lang).join("cues"), true, &mut cues);
        }
    }
    cues.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    cues
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_name_becomes_the_instruction() {
        assert_eq!(custom_cue_label("subir_intensidad_fuerte"), "Subir intensidad fuerte");
        assert_eq!(custom_cue_label("todos-arriba"), "Todos arriba");
        assert_eq!(custom_cue_label("Ya"), "Ya");
        assert_eq!(custom_cue_label("ñandú_suave"), "Ñandú suave");
    }

    #[test]
    fn ai_cues_have_their_prefix_in_the_file_and_not_in_the_menu() {
        assert_eq!(ai_cue_name("¡Todos arriba!").as_deref(), Some("ia_todos_arriba"));
        assert_eq!(ai_cue_name("  Última vez,  coro ").as_deref(), Some("ia_última_vez_coro"));
        assert_eq!(ai_cue_name("¿?"), None);
        assert!(is_ai_cue_name("ia_todos_arriba"));
        assert!(!is_ai_cue_name("ia_"));
        assert!(!is_ai_cue_name("idea_nueva"));
        assert_eq!(custom_cue_label("ia_última_vez_coro"), "Última vez coro");
        assert_eq!(custom_cue_label("subir_intensidad"), "Subir intensidad");
    }

    #[test]
    fn builtin_cue_files_are_not_custom() {
        assert!(is_builtin_cue_name("build"));
        assert!(is_builtin_cue_name("tempo_up"));
        assert!(!is_builtin_cue_name("subir_intensidad_fuerte"));
        assert!(!is_builtin_cue_name("custom"));
    }

    #[test]
    fn scans_the_user_folder_and_unknown_files_of_the_pack() {
        let root = std::env::temp_dir().join(format!(
            "lt-custom-cues-{}",
            std::process::id()
        ));
        let user = root.join("user");
        let pack_cues = root.join("voices").join("es").join("cues");
        std::fs::create_dir_all(&user).unwrap();
        std::fs::create_dir_all(&pack_cues).unwrap();
        for (dir, file) in [
            (&user, "Todos_arriba.WAV"),
            (&user, "notas.txt"),
            (&pack_cues, "build.wav"),
            (&pack_cues, "subir_intensidad_fuerte.wav"),
            (&pack_cues, "Todos_arriba.wav"),
        ] {
            std::fs::write(dir.join(file), b"RIFF").unwrap();
        }

        let cues = scan_custom_cues(Some(&user), Some(&root.join("voices")), "es");
        let names: Vec<&str> = cues.iter().map(|cue| cue.name.as_str()).collect();
        assert_eq!(names, vec!["subir_intensidad_fuerte", "Todos_arriba"]);
        // Con el mismo nombre gana la carpeta del usuario.
        assert!(cues[1].path.starts_with(&user));
        assert_eq!(cues[0].label, "Subir intensidad fuerte");

        // Sin carpetas, ninguno.
        assert!(scan_custom_cues(None, None, "es").is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }
}
