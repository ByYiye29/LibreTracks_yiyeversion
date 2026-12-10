//! Guardia de edición de las canciones con arreglo aplicado.
//!
//! Invariante: si una región tiene `applied_arrangement_id`, su contenido es
//! exactamente `build_arrangement(original, bloques)` colocado en su inicio,
//! donde un bloque puede traer su propio contenido.
//!
//! Una edición de clips, MIDI, vídeo o avisos dentro de una canción arreglada
//! se queda en el bloque donde cae: ese bloque guarda lo que ahora hay en su
//! tramo (`ArrangementBlock::content`) y la región se reescribe con lo que
//! construye el arreglo, así que el invariante vuelve a cumplirse
//! (`absorb_block_edits`). Lo que cambia la forma de la canción (marcas de
//! sección, tempo, compás, nota, duración) se rechaza con
//! `DesktopError::SongStructureLocked` y la UI ofrece "Editar original".
//!
//! Se comprueba en `persist_song_update_internal`, por donde pasan todas las
//! ediciones (UI, atajos, MIDI, remote, arrastres en vivo, deshacer), antes de
//! tocar nada.
//!
//! Excepciones que no se bloquean porque se pueden reflejar en el original:
//! - borrar una pista: sus clips salen también del original;
//! - mover o reordenar la canción: el original no cambia (se compara en
//!   relativo);
//! - renombrar o recolorear una marca: se propaga a sus copias `~n` y al
//!   original;
//! - cambiar la nota de una canción que no modula: se propaga al original.
//!
//! Lo que es de la pista (volumen, mute, solo, pan, rutas, color, nombre) no
//! toca el contenido de la región y nunca dispara la guardia.

use std::collections::{HashMap, HashSet};

use libretracks_core::song_structure::{
    block_windows, capture_original, extract_block_content, owning_region_id, BlockWindow,
    BuiltRegion,
};
use libretracks_core::{
    Arrangement, ArrangementBlock, BlockContent, FreeArrangement, SongStructure, Clip, KeyChange, Marker, MarkerCategory, MidiClip, Song,
    TempoMarker, TimeSignatureMarker, VideoClip,
};
use serde::Serialize;
use serde_json::Value;

use crate::audio::automation::AutomationCue;
use crate::infra::error::DesktopError;

use super::song_structure::{built_for_region, replace_region_items, sort_markers_if_needed};

/// Tolerancia al comparar posiciones: mover una canción suma el delta en coma
/// flotante y puede no coincidir bit a bit con colocar el original.
const POSITION_TOLERANCE: f64 = 1e-6;

/// Id base de una copia: `"coro~2"` → `"coro"`.
fn base_id(id: &str) -> &str {
    match id.rsplit_once('~') {
        Some((base, suffix))
            if !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()) =>
        {
            base
        }
        _ => id,
    }
}

/// Aplica las excepciones a `song` y mantiene el invariante de las canciones
/// con original:
///
/// - **El original no se edita.** Una edición en una canción que suena con
///   su original se queda en un arreglo nuevo («Arreglo N»), copia libre del
///   original con el cambio; el original queda como se guardó.
/// - **Los arreglos se editan libremente.** Lo que cabe en un bloque (clips,
///   MIDI, vídeo, avisos) se queda en ese bloque, como siempre. Lo que cambia
///   la forma (marcas de sección, tempo, compás, nota, duración) convierte el
///   arreglo en libre: guarda una copia completa de lo que suena
///   (`Arrangement::free`) y sigue a la línea de tiempo desde entonces.
///
/// `cues` son las cues de automatización de la línea de tiempo con las que
/// queda esta edición (las copias libres las guardan).
pub(super) fn reconcile_song_structures(
    previous: &Song,
    song: &mut Song,
    cues: &[AutomationCue],
) -> Result<(), DesktopError> {
    if !song.regions.iter().any(|region| region.structure.is_some()) {
        return Ok(());
    }
    drop_deleted_tracks_from_originals(song);
    propagate_marker_renames(previous, song);
    propagate_single_key_edits(previous, song);
    propagate_transpose_edits(previous, song);
    keep_originals_fixed(previous, song, cues)?;
    if song.regions.iter().any(|region| {
        region
            .structure
            .as_ref()
            .is_some_and(|structure| block_arrangement(structure).is_some())
    }) {
        // Cada vuelta convierte en libre un arreglo que no podía absorber la
        // edición: termina como mucho en tantas vueltas como canciones.
        loop {
            let mut attempt = song.clone();
            let outcome = absorb_block_edits(previous, &mut attempt)
                .and_then(|()| check_applied_regions(previous, &attempt));
            match outcome {
                Ok(()) => {
                    *song = attempt;
                    break;
                }
                Err(DesktopError::SongStructureLocked { region_id, .. })
                    if make_arrangement_free(song, &region_id, cues) => {}
                Err(error) => return Err(error),
            }
        }
    }
    refresh_free_arrangements(previous, song, cues);
    Ok(())
}

/// Deja la canción en algo que se puede guardar, pase lo que pase con los
/// arreglos: editar tiene que poder hacerse siempre, aunque el resultado no
/// sea «coherente». Un original tomado de una canción ya arreglada trae ids de
/// copia (`x~2`) y repetir un bloque puede crear otra vez ese mismo id; un
/// original viejo puede traer clips de pistas que ya no existen.
///
/// - Clips de pistas que no existen o de otro tipo: fuera.
/// - Ids repetidos (clips, MIDI, vídeo, marcas): el segundo pasa a `id~n`, el
///   primer `n` libre.
///
/// Solo para canciones con original (arreglos); el resto no pasa por aquí.
pub(super) fn sanitize_song_content(song: &mut Song) {
    use libretracks_core::TrackKind;
    if !song.regions.iter().any(|region| region.structure.is_some()) {
        return;
    }
    let kinds: HashMap<String, TrackKind> = song
        .tracks
        .iter()
        .map(|track| (track.id.clone(), track.kind))
        .collect();
    let audio_ok = |track_id: &str| {
        matches!(kinds.get(track_id), Some(kind) if !matches!(kind, TrackKind::Folder | TrackKind::Midi | TrackKind::Video))
    };
    song.clips.retain(|clip| audio_ok(&clip.track_id));
    song.midi_clips
        .retain(|clip| matches!(kinds.get(&clip.track_id), Some(TrackKind::Midi)));
    song.video_clips
        .retain(|clip| matches!(kinds.get(&clip.track_id), Some(TrackKind::Video)));

    fn unique_ids<T>(items: &mut [T], id: impl Fn(&mut T) -> &mut String) {
        let mut seen: HashSet<String> = HashSet::new();
        let all: HashSet<String> = items.iter_mut().map(|item| id(item).clone()).collect();
        for item in items.iter_mut() {
            let current = id(item);
            if seen.insert(current.clone()) {
                continue;
            }
            let base = base_id(current).to_string();
            let mut n = 2;
            let fresh = loop {
                let candidate = format!("{base}~{n}");
                if !seen.contains(&candidate) && !all.contains(&candidate) {
                    break candidate;
                }
                n += 1;
            };
            *current = fresh.clone();
            seen.insert(fresh);
        }
    }
    unique_ids(&mut song.clips, |clip| &mut clip.id);
    unique_ids(&mut song.midi_clips, |clip| &mut clip.id);
    unique_ids(&mut song.video_clips, |clip| &mut clip.id);
    unique_ids(&mut song.section_markers, |marker| &mut marker.id);
    unique_ids(&mut song.tempo_markers, |marker| &mut marker.id);
    unique_ids(&mut song.time_signature_markers, |marker| &mut marker.id);
}

/// El arreglo aplicado, si se construye con bloques (no es libre).
fn block_arrangement(structure: &SongStructure) -> Option<&Arrangement> {
    structure
        .applied_arrangement()
        .filter(|arrangement| arrangement.free.is_none())
}

/// Copia libre de lo que suena ahora en la región.
fn capture_free(song: &Song, cues: &[AutomationCue], region_id: &str) -> Option<FreeArrangement> {
    let (content, sections, _) = capture_original(song, cues, region_id).ok()?;
    Some(FreeArrangement { content, sections })
}

/// Convierte en libre el arreglo aplicado de `region_id` con lo que suena
/// ahora. Devuelve si lo hizo.
fn make_arrangement_free(song: &mut Song, region_id: &str, cues: &[AutomationCue]) -> bool {
    let Some(free) = capture_free(song, cues, region_id) else {
        return false;
    };
    let Some(arrangement) = song
        .regions
        .iter_mut()
        .find(|region| region.id == region_id)
        .and_then(|region| region.structure.as_mut())
        .and_then(|structure| {
            let id = structure.applied_arrangement_id.clone()?;
            structure.arrangements.iter_mut().find(|a| a.id == id)
        })
    else {
        return false;
    };
    if arrangement.free.is_some() {
        return false;
    }
    arrangement.free = Some(free);
    true
}

/// Un arreglo libre aplicado sigue a la línea de tiempo: si su canción cambió,
/// su copia se vuelve a tomar.
fn refresh_free_arrangements(previous: &Song, song: &mut Song, cues: &[AutomationCue]) {
    let lists_equal = content_lists_equal(previous, song);
    let touched = if lists_equal { Vec::new() } else { touched_positions(previous, song) };
    let pending: Vec<String> = song
        .regions
        .iter()
        .filter(|region| {
            let Some(structure) = region.structure.as_ref() else {
                return false;
            };
            if structure.applied_arrangement().is_none_or(|a| a.free.is_none()) {
                return false;
            }
            let same_place = previous.regions.iter().any(|old| {
                old.id == region.id
                    && old.start_seconds == region.start_seconds
                    && old.end_seconds == region.end_seconds
                    && old.key == region.key
                    && old.key_changes == region.key_changes
                    && old.transpose_semitones == region.transpose_semitones
                    && old.pitch_changes == region.pitch_changes
            });
            if lists_equal && same_place {
                return false;
            }
            region_touched(previous, song, region, &touched)
                || previous
                    .regions
                    .iter()
                    .find(|old| old.id == region.id)
                    .is_none_or(|old| old.structure != region.structure)
        })
        .map(|region| region.id.clone())
        .collect();
    for region_id in pending {
        let Some(free) = capture_free(song, cues, &region_id) else {
            continue;
        };
        if let Some(arrangement) = song
            .regions
            .iter_mut()
            .find(|region| region.id == region_id)
            .and_then(|region| region.structure.as_mut())
            .and_then(|structure| {
                let id = structure.applied_arrangement_id.clone()?;
                structure.arrangements.iter_mut().find(|a| a.id == id)
            })
        {
            if arrangement.free.as_ref() != Some(&free) {
                arrangement.free = Some(free);
            }
        }
    }
}

/// El original no se edita: si la edición cambió una canción que suena con
/// su original, el cambio pasa a un arreglo nuevo, copia libre con el cambio,
/// y el original queda como estaba.
///
/// Las sesiones de antes podían tener la línea de tiempo cambiada sin que el
/// original lo supiera (se volvía a tomar al aplicar un arreglo): en ese
/// caso, primero el original se toma de cómo estaba la canción antes de esta
/// edición, como hacía la app.
fn keep_originals_fixed(
    previous: &Song,
    song: &mut Song,
    cues: &[AutomationCue],
) -> Result<(), DesktopError> {
    if content_lists_equal(previous, song) {
        return Ok(());
    }
    let touched = touched_positions(previous, song);
    let candidates: Vec<String> = song
        .regions
        .iter()
        .filter(|region| {
            region
                .structure
                .as_ref()
                .is_some_and(|structure| structure.applied_arrangement_id.is_none())
                && region_touched(previous, song, region, &touched)
        })
        .map(|region| region.id.clone())
        .collect();
    for region_id in candidates {
        let Some(old_region) = previous.regions.iter().find(|r| r.id == region_id) else {
            continue;
        };
        let Some(old_structure) = old_region.structure.as_ref() else {
            continue;
        };
        if old_structure.applied_arrangement_id.is_some() {
            // Acaba de volver al original (aplicar «Original»): no es una
            // edición.
            continue;
        }
        let region = song.regions.iter().find(|r| r.id == region_id).expect("región");
        let structure = region.structure.as_ref().expect("estructura");
        if region_matches(song, region, structure) {
            continue;
        }
        if !region_matches(previous, old_region, old_structure) {
            // Original viejo: se toma de cómo estaba antes de esta edición.
            let mut before = previous.clone();
            let refreshed = super::song_structure::capture_into(&mut before, cues, &region_id)
                .ok()
                .and_then(|_| {
                    before
                        .regions
                        .iter()
                        .find(|r| r.id == region_id)
                        .and_then(|r| r.structure.clone())
                });
            if let Some(refreshed) = refreshed {
                let region = song.regions.iter_mut().find(|r| r.id == region_id).expect("región");
                region.structure = Some(refreshed);
                let region = song.regions.iter().find(|r| r.id == region_id).expect("región");
                if region_matches(song, region, region.structure.as_ref().expect("estructura")) {
                    continue;
                }
            }
        }
        fork_original(song, &region_id, cues);
    }
    Ok(())
}

/// Crea «Arreglo N», copia libre de lo que suena ahora en `region_id`, y lo
/// deja aplicado.
fn fork_original(song: &mut Song, region_id: &str, cues: &[AutomationCue]) {
    let Some(free) = capture_free(song, cues, region_id) else {
        return;
    };
    let Some(structure) = song
        .regions
        .iter_mut()
        .find(|region| region.id == region_id)
        .and_then(|region| region.structure.as_mut())
    else {
        return;
    };
    let taken: HashSet<String> = structure
        .arrangements
        .iter()
        .flat_map(|a| std::iter::once(a.id.clone()).chain(a.blocks.iter().map(|b| b.id.clone())))
        .collect();
    let mut n = structure.arrangements.len() + 1;
    let (id, name) = loop {
        let id = format!("arreglo-{n}");
        let name = format!("Arreglo {n}");
        let name_taken = structure.arrangements.iter().any(|a| a.name == name);
        if !taken.contains(&id) && !name_taken {
            break (id, name);
        }
        n += 1;
    };
    let blocks = structure
        .sections
        .iter()
        .enumerate()
        .map(|(index, section)| ArrangementBlock {
            id: format!("{id}-{index}"),
            section_marker_id: section.marker_id.clone(),
            content: None,
        })
        .collect();
    structure.arrangements.push(Arrangement {
        id: id.clone(),
        name,
        blocks,
        free: Some(free),
    });
    structure.applied_arrangement_id = Some(id);
}

/// Borrar una pista saca sus clips del original y de los bloques editados:
/// reaplicar no la resucita.
fn drop_deleted_tracks_from_originals(song: &mut Song) {
    let tracks: HashSet<String> = song.tracks.iter().map(|track| track.id.clone()).collect();
    for structure in song.structures_mut() {
        structure.retain_tracks(|track_id| tracks.contains(track_id));
    }
}

/// Renombrar o recolorear una marca de una canción con arreglo aplicado
/// cambia también sus copias y el original, por el id base.
fn propagate_marker_renames(previous: &Song, song: &mut Song) {
    let before: HashMap<&str, &Marker> = previous
        .section_markers
        .iter()
        .map(|marker| (marker.id.as_str(), marker))
        .collect();
    let mut changes: Vec<(String, String, Option<String>)> = Vec::new();
    for marker in &song.section_markers {
        let Some(old) = before.get(marker.id.as_str()) else {
            continue;
        };
        if old.name == marker.name && old.color == marker.color {
            continue;
        }
        let applied = owning_region_id(song, marker.start_seconds)
            .and_then(|id| song.regions.iter().find(|region| region.id == id))
            .and_then(|region| region.structure.as_ref())
            .is_some_and(|structure| structure.applied_arrangement_id.is_some());
        // Un aviso de un bloque editado es suyo: renombrarlo no toca las
        // copias ni el original (`absorb_block_edits` lo guarda en su bloque).
        if applied && !in_edited_block(song, marker.start_seconds) {
            changes.push((
                base_id(&marker.id).to_string(),
                marker.name.clone(),
                marker.color.clone(),
            ));
        }
    }
    for (base, name, color) in changes {
        let edited: Vec<bool> = song
            .section_markers
            .iter()
            .map(|marker| in_edited_block(song, marker.start_seconds))
            .collect();
        for (marker, _) in song
            .section_markers
            .iter_mut()
            .zip(edited)
            .filter(|(marker, edited)| !edited && base_id(&marker.id) == base)
        {
            marker.name = name.clone();
            marker.color = color.clone();
        }
        for structure in song
            .regions
            .iter_mut()
            .filter_map(|region| region.structure.as_mut())
        {
            for marker in structure
                .original
                .section_markers
                .iter_mut()
                .filter(|marker| marker.id == base)
            {
                marker.name = name.clone();
                marker.color = color.clone();
            }
        }
    }
}

/// Cambiar la nota de una canción arreglada que no modula no rompe nada: todas
/// sus secciones están en esa nota, así que se apunta también en el original.
/// Con cambios de nota no hay una sola respuesta y la guardia lo rechaza.
fn propagate_single_key_edits(previous: &Song, song: &mut Song) {
    for region in &mut song.regions {
        let Some(old) = previous.regions.iter().find(|old| old.id == region.id) else {
            continue;
        };
        if old.key == region.key || !region.key_changes.is_empty() {
            continue;
        }
        let Some(structure) = region.structure.as_mut() else {
            continue;
        };
        if structure.applied_arrangement_id.is_none() {
            continue;
        }
        if let Some(keys) = structure.original.keys.as_mut() {
            if keys.changes.is_empty() {
                keys.key = region.key.clone();
            }
        }
    }
}

/// Transponer una canción arreglada entera (sus botones de siempre) desplaza
/// también sus cambios de tono; se apunta igual en el original, para que
/// volver a aplicar el arreglo no lo deshaga.
fn propagate_transpose_edits(previous: &Song, song: &mut Song) {
    for region in &mut song.regions {
        let Some(old) = previous.regions.iter().find(|old| old.id == region.id) else {
            continue;
        };
        let delta = region.transpose_semitones - old.transpose_semitones;
        if delta == 0 {
            continue;
        }
        let Some(structure) = region.structure.as_mut() else {
            continue;
        };
        if structure.applied_arrangement_id.is_none() {
            continue;
        }
        if let Some(pitch) = structure.original.pitch.as_mut() {
            pitch.transpose += delta;
            for change in &mut pitch.changes {
                change.semitones = (change.semitones + delta).clamp(-12, 12);
            }
        }
    }
}

/// Si `position` cae en un bloque con contenido propio del arreglo aplicado.
fn in_edited_block(song: &Song, position: f64) -> bool {
    let Some(region) = owning_region_id(song, position)
        .and_then(|id| song.regions.iter().find(|region| region.id == id))
    else {
        return false;
    };
    let Some(structure) = region.structure.as_ref() else {
        return false;
    };
    let Some(arrangement) = block_arrangement(structure) else {
        return false;
    };
    let Ok(windows) = block_windows(&structure.sections, &arrangement.blocks) else {
        return false;
    };
    let relative = position - region.start_seconds;
    windows
        .iter()
        .zip(&arrangement.blocks)
        .any(|(window, block)| {
            block.content.is_some()
                && relative >= window.start_seconds - POSITION_TOLERANCE
                && relative < window.end_seconds - POSITION_TOLERANCE
        })
}

/// Lo de la región en las listas del timeline.
struct RegionItems<'a> {
    clips: Vec<Clip>,
    midi_clips: Vec<MidiClip>,
    video_clips: Vec<VideoClip>,
    markers: Vec<Marker>,
    tempo_markers: Vec<&'a TempoMarker>,
    signature_markers: Vec<&'a TimeSignatureMarker>,
}

fn region_items<'a>(song: &'a Song, region_id: &str) -> RegionItems<'a> {
    let mine = |position: f64| owning_region_id(song, position) == Some(region_id);
    RegionItems {
        clips: song
            .clips
            .iter()
            .filter(|c| mine(c.timeline_start_seconds))
            .cloned()
            .collect(),
        midi_clips: song
            .midi_clips
            .iter()
            .filter(|c| mine(c.timeline_start_seconds))
            .cloned()
            .collect(),
        video_clips: song
            .video_clips
            .iter()
            .filter(|c| mine(c.timeline_start_seconds))
            .cloned()
            .collect(),
        markers: song
            .section_markers
            .iter()
            .filter(|m| mine(m.start_seconds))
            .cloned()
            .collect(),
        tempo_markers: song.tempo_markers.iter().filter(|m| mine(m.start_seconds)).collect(),
        signature_markers: song
            .time_signature_markers
            .iter()
            .filter(|m| mine(m.start_seconds))
            .collect(),
    }
}

/// Lo que cambia la forma de la canción sigue como lo construye el arreglo:
/// duración, marcas de sección, tempo, compás y nota.
fn shape_matches(
    expected: &BuiltRegion,
    length: f64,
    items: &RegionItems<'_>,
    region: &libretracks_core::SongRegion,
) -> bool {
    let sections = |markers: &[Marker]| -> Vec<Marker> {
        markers
            .iter()
            .filter(|m| m.category() == MarkerCategory::Section)
            .cloned()
            .collect()
    };
    (length - expected.duration_seconds).abs() <= POSITION_TOLERANCE
        && same_items(
            &sections(&expected.section_markers),
            sections(&items.markers).iter(),
            |m: &Marker| &m.id,
        )
        && same_items(
            &expected.tempo_markers,
            items.tempo_markers.iter().copied(),
            |m: &TempoMarker| &m.id,
        )
        && same_items(
            &expected.time_signature_markers,
            items.signature_markers.iter().copied(),
            |m: &TimeSignatureMarker| &m.id,
        )
        && expected.keys.as_ref().is_none_or(|keys| {
            keys.key == region.key
                && same_items(&keys.changes, region.key_changes.iter(), |c: &KeyChange| &c.id)
        })
        && same_pitch_changes(expected.pitch.as_ref(), region)
}

/// Los cambios de tono de la región son los que construye el arreglo. La
/// transposición de arranque no se compara: transponer la canción entera se
/// apunta también en el original (`propagate_transpose_edits`).
fn same_pitch_changes(expected: Option<&libretracks_core::PitchMap>, region: &libretracks_core::SongRegion) -> bool {
    expected.is_none_or(|pitch| {
        same_items(&pitch.changes, region.pitch_changes.iter(), |c: &libretracks_core::PitchChange| &c.id)
    })
}

/// El contenido de un bloque en `items` (sus cues, siempre las construidas:
/// una edición del `Song` no las toca).
fn block_content_in(
    window: &BlockWindow,
    region_start: f64,
    is_last: bool,
    clips: &[Clip],
    midi_clips: &[MidiClip],
    video_clips: &[VideoClip],
    markers: &[Marker],
    expected: &BuiltRegion,
) -> BlockContent {
    extract_block_content(
        window,
        region_start,
        is_last,
        clips,
        midi_clips,
        video_clips,
        markers,
        &expected.automation_cues,
    )
}

fn contents_close(left: &BlockContent, right: &BlockContent) -> bool {
    match (serde_json::to_value(left), serde_json::to_value(right)) {
        (Ok(left), Ok(right)) => values_close(&left, &right),
        _ => false,
    }
}

/// Las ediciones de clips, MIDI, vídeo y avisos en una canción arreglada se
/// quedan en el bloque donde caen: cada bloque cuyo tramo ya no es lo que
/// construía guarda lo que ahora tiene, y la región se reescribe con lo que
/// construye el arreglo con esos bloques (un clip que cruza la frontera de un
/// bloque editado queda partido en ella). Si cambió la forma de la canción no
/// absorbe nada: `check_applied_regions` lo rechaza.
fn absorb_block_edits(previous: &Song, song: &mut Song) -> Result<(), DesktopError> {
    if content_lists_equal(previous, song) {
        return Ok(());
    }
    let applied: Vec<String> = song
        .regions
        .iter()
        .filter(|region| {
            region
                .structure
                .as_ref()
                .is_some_and(|structure| structure.applied_arrangement_id.is_some())
        })
        .map(|region| region.id.clone())
        .collect();
    for region_id in applied {
        let Some(region) = song.regions.iter().find(|r| r.id == region_id) else {
            continue;
        };
        let structure = region.structure.as_ref().expect("filtrada arriba");
        let Some(arrangement) = block_arrangement(structure) else {
            continue;
        };
        let Ok(expected) = built_for_region(structure, region.start_seconds) else {
            continue;
        };
        let items = region_items(song, &region_id);
        let length = region.end_seconds - region.start_seconds;
        if !shape_matches(&expected, length, &items, region) {
            continue;
        }
        let Ok(windows) = block_windows(&structure.sections, &arrangement.blocks) else {
            continue;
        };
        let last = windows.len().saturating_sub(1);
        let start = region.start_seconds;
        let mut updated: Vec<ArrangementBlock> = arrangement.blocks.clone();
        let mut changed = false;
        for (index, window) in windows.iter().enumerate() {
            let now = block_content_in(
                window,
                start,
                index == last,
                &items.clips,
                &items.midi_clips,
                &items.video_clips,
                &items.markers,
                &expected,
            );
            let before = block_content_in(
                window,
                start,
                index == last,
                &expected.clips,
                &expected.midi_clips,
                &expected.video_clips,
                &expected.section_markers,
                &expected,
            );
            if !contents_close(&now, &before) {
                updated[index].content = Some(now);
                changed = true;
            }
        }
        if !changed {
            continue;
        }
        let arrangement_id = arrangement.id.clone();
        let region = song
            .regions
            .iter_mut()
            .find(|r| r.id == region_id)
            .expect("región");
        let structure = region.structure.as_mut().expect("estructura");
        if let Some(target) = structure
            .arrangements
            .iter_mut()
            .find(|a| a.id == arrangement_id)
        {
            target.blocks = updated;
        }
        let Ok(rebuilt) = built_for_region(structure, region.start_seconds) else {
            return Err(DesktopError::SongStructureLocked {
                region_id: region_id.clone(),
                arrangement_name: structure
                    .applied_arrangement()
                    .map(|a| a.name.clone())
                    .unwrap_or_default(),
            });
        };
        write_region_content(song, &region_id, rebuilt);
    }
    Ok(())
}

/// Sustituye clips, MIDI, vídeo y marcas de la región por los construidos. El
/// tempo, el compás y la nota no cambian (lo garantiza `shape_matches`).
fn write_region_content(song: &mut Song, region_id: &str, built: BuiltRegion) {
    // La pertenencia solo depende de las regiones, que no cambian aquí.
    let regions = song.clone();
    let mine = |position: f64| owning_region_id(&regions, position) == Some(region_id);
    replace_region_items(&mut song.clips, built.clips, |c| &c.id, |c| {
        mine(c.timeline_start_seconds)
    });
    replace_region_items(&mut song.video_clips, built.video_clips, |c| &c.id, |c| {
        mine(c.timeline_start_seconds)
    });
    replace_region_items(&mut song.midi_clips, built.midi_clips, |c| &c.id, |c| {
        mine(c.timeline_start_seconds)
    });
    replace_region_items(&mut song.section_markers, built.section_markers, |m| &m.id, |m| {
        mine(m.start_seconds)
    });
    sort_markers_if_needed(song);
}

/// Posiciones (antes y después) de lo que esta edición añadió, quitó o
/// cambió en las listas del timeline. Sirve para mirar solo las canciones
/// tocadas.
fn touched_positions(previous: &Song, song: &Song) -> Vec<f64> {
    fn diff<T: PartialEq>(
        old: &[T],
        new: &[T],
        id: impl Fn(&T) -> &str,
        at: impl Fn(&T) -> f64,
        out: &mut Vec<f64>,
    ) {
        if old == new {
            return;
        }
        let before: HashMap<&str, &T> = old.iter().map(|item| (id(item), item)).collect();
        let after: HashMap<&str, &T> = new.iter().map(|item| (id(item), item)).collect();
        for item in new {
            match before.get(id(item)) {
                Some(old_item) if *old_item == item => {}
                Some(old_item) => {
                    out.push(at(old_item));
                    out.push(at(item));
                }
                None => out.push(at(item)),
            }
        }
        for item in old {
            if !after.contains_key(id(item)) {
                out.push(at(item));
            }
        }
    }
    let mut out = Vec::new();
    diff(&previous.clips, &song.clips, |c| &c.id, |c| c.timeline_start_seconds, &mut out);
    diff(&previous.midi_clips, &song.midi_clips, |c| &c.id, |c| c.timeline_start_seconds, &mut out);
    diff(&previous.video_clips, &song.video_clips, |c| &c.id, |c| c.timeline_start_seconds, &mut out);
    diff(&previous.section_markers, &song.section_markers, |m| &m.id, |m| m.start_seconds, &mut out);
    diff(&previous.tempo_markers, &song.tempo_markers, |m| &m.id, |m| m.start_seconds, &mut out);
    diff(
        &previous.time_signature_markers,
        &song.time_signature_markers,
        |m| &m.id,
        |m| m.start_seconds,
        &mut out,
    );
    out
}

/// Si la edición tocó la canción `region` (algo en su tramo, antes o
/// después, o la canción misma).
fn region_touched(previous: &Song, song: &Song, region: &libretracks_core::SongRegion, touched: &[f64]) -> bool {
    let Some(old) = previous.regions.iter().find(|old| old.id == region.id) else {
        return true;
    };
    if old.start_seconds != region.start_seconds
        || old.end_seconds != region.end_seconds
        || old.key != region.key
        || old.key_changes != region.key_changes
        || old.transpose_semitones != region.transpose_semitones
        || old.pitch_changes != region.pitch_changes
    {
        return true;
    }
    touched.iter().any(|&position| {
        owning_region_id(song, position) == Some(region.id.as_str())
            || owning_region_id(previous, position) == Some(region.id.as_str())
    })
}

fn content_lists_equal(previous: &Song, song: &Song) -> bool {
    previous.clips == song.clips
        && previous.midi_clips == song.midi_clips
        && previous.video_clips == song.video_clips
        && previous.section_markers == song.section_markers
        && previous.tempo_markers == song.tempo_markers
        && previous.time_signature_markers == song.time_signature_markers
}

fn check_applied_regions(previous: &Song, song: &Song) -> Result<(), DesktopError> {
    let lists_equal = content_lists_equal(previous, song);
    for region in &song.regions {
        let Some(structure) = &region.structure else {
            continue;
        };
        let Some(arrangement) = block_arrangement(structure) else {
            continue;
        };
        let old_region = previous.regions.iter().find(|r| r.id == region.id);
        let same_place = old_region.is_some_and(|old| {
            old.start_seconds == region.start_seconds
                && old.end_seconds == region.end_seconds
                && old.structure.as_ref() == Some(structure)
                && old.key == region.key
                && old.key_changes == region.key_changes
        });
        if lists_equal && same_place {
            continue;
        }
        if !region_matches(song, region, structure) {
            return Err(DesktopError::SongStructureLocked {
                region_id: region.id.clone(),
                arrangement_name: arrangement.name.clone(),
            });
        }
    }
    Ok(())
}

/// Si lo que hay en la línea de tiempo para `region` es exactamente lo que
/// construye `structure` en su estado aplicado (original o arreglo).
fn region_matches(song: &Song, region: &libretracks_core::SongRegion, structure: &SongStructure) -> bool {
    let Ok(expected) = built_for_region(structure, region.start_seconds) else {
        return false;
    };
    let length = region.end_seconds - region.start_seconds;
    if (length - expected.duration_seconds).abs() > POSITION_TOLERANCE {
        return false;
    }
    let mine = |position: f64| owning_region_id(song, position) == Some(region.id.as_str());
    same_items(
        &expected.clips,
        song.clips.iter().filter(|c| mine(c.timeline_start_seconds)),
        |c: &Clip| &c.id,
    ) && same_items(
        &expected.midi_clips,
        song.midi_clips
            .iter()
            .filter(|c| mine(c.timeline_start_seconds)),
        |c: &MidiClip| &c.id,
    ) && same_items(
        &expected.video_clips,
        song.video_clips
            .iter()
            .filter(|c| mine(c.timeline_start_seconds)),
        |c: &VideoClip| &c.id,
    ) && same_items(
        &expected.section_markers,
        song.section_markers
            .iter()
            .filter(|m| mine(m.start_seconds)),
        |m: &Marker| &m.id,
    ) && same_items(
        &expected.tempo_markers,
        song.tempo_markers.iter().filter(|m| mine(m.start_seconds)),
        |m: &TempoMarker| &m.id,
    ) && same_items(
        &expected.time_signature_markers,
        song.time_signature_markers
            .iter()
            .filter(|m| mine(m.start_seconds)),
        |m: &TimeSignatureMarker| &m.id,
    ) && expected.keys.as_ref().is_none_or(|keys| {
        keys.key == region.key
            && same_items(&keys.changes, region.key_changes.iter(), |c: &KeyChange| &c.id)
    }) && same_pitch_changes(expected.pitch.as_ref(), region)
}

/// Mismos elementos (por id, sin importar el orden) y mismos valores, con
/// tolerancia en los números.
fn same_items<'a, T: Serialize + 'a>(
    expected: &[T],
    actual: impl Iterator<Item = &'a T>,
    id_of: impl Fn(&T) -> &String,
) -> bool {
    let actual: Vec<&T> = actual.collect();
    if actual.len() != expected.len() {
        return false;
    }
    let by_id: HashMap<&String, &T> = actual.iter().map(|item| (id_of(item), *item)).collect();
    expected.iter().all(|item| {
        by_id.get(id_of(item)).is_some_and(|found| {
            match (serde_json::to_value(item), serde_json::to_value(found)) {
                (Ok(left), Ok(right)) => values_close(&left, &right),
                _ => false,
            }
        })
    })
}

fn values_close(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => match (a.as_f64(), b.as_f64()) {
            (Some(a), Some(b)) => (a - b).abs() <= POSITION_TOLERANCE,
            _ => a == b,
        },
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| values_close(x, y))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, x)| b.get(key).is_some_and(|y| values_close(x, y)))
        }
        _ => left == right,
    }
}

/// Las cues viven fuera del `Song` (en `automation.ltautomation`). Crear,
/// editar, mover o borrar una cue dentro de una canción con arreglo aplicado
/// se queda en el bloque donde cae, como un clip: `new_cues` es la lista
/// completa tras la edición; los bloques cuyas cues cambiaron guardan su
/// contenido, la región se reescribe con lo construido y las cues de la
/// región pasan a ser las construidas. Devuelve si tocó alguna canción
/// arreglada (entonces `song` cambió y hay que persistirlo con las cues).
pub(super) fn absorb_cue_edits(
    song: &mut Song,
    old_cues: &[AutomationCue],
    new_cues: &mut Vec<AutomationCue>,
) -> Result<bool, DesktopError> {
    let applied: Vec<String> = song
        .regions
        .iter()
        .filter(|region| {
            region
                .structure
                .as_ref()
                .is_some_and(|structure| structure.applied_arrangement_id.is_some())
        })
        .map(|region| region.id.clone())
        .collect();
    let mut touched = false;
    for region_id in applied {
        let owned = |cues: &[AutomationCue], song: &Song| -> Vec<AutomationCue> {
            cues.iter()
                .filter(|cue| owning_region_id(song, cue.at_seconds) == Some(region_id.as_str()))
                .cloned()
                .collect()
        };
        let old_owned = owned(old_cues, song);
        let new_owned = owned(new_cues, song);
        if old_owned == new_owned {
            continue;
        }
        let region = song
            .regions
            .iter()
            .find(|r| r.id == region_id)
            .expect("región");
        let structure = region.structure.as_ref().expect("estructura");
        if block_arrangement(structure).is_none() {
            // Arreglo libre: su copia guarda las cues nuevas tal cual.
            if let Some(free) = capture_free(song, new_cues, &region_id) {
                if let Some(arrangement) = song
                    .regions
                    .iter_mut()
                    .find(|r| r.id == region_id)
                    .and_then(|r| r.structure.as_mut())
                    .and_then(|structure| {
                        let id = structure.applied_arrangement_id.clone()?;
                        structure.arrangements.iter_mut().find(|a| a.id == id)
                    })
                {
                    arrangement.free = Some(free);
                    touched = true;
                }
            }
            continue;
        }
        let arrangement = structure.applied_arrangement().expect("aplicado");
        let locked = || DesktopError::SongStructureLocked {
            region_id: region_id.clone(),
            arrangement_name: arrangement.name.clone(),
        };
        let expected = built_for_region(structure, region.start_seconds).map_err(|_| locked())?;
        let windows =
            block_windows(&structure.sections, &arrangement.blocks).map_err(|_| locked())?;
        let last = windows.len().saturating_sub(1);
        let start = region.start_seconds;
        let mut updated = arrangement.blocks.clone();
        let mut changed = false;
        for (index, window) in windows.iter().enumerate() {
            let extract = |cues: &[AutomationCue]| {
                extract_block_content(
                    window,
                    start,
                    index == last,
                    &expected.clips,
                    &expected.midi_clips,
                    &expected.video_clips,
                    &expected.section_markers,
                    cues,
                )
            };
            let now = extract(&new_owned);
            if !contents_close(&now, &extract(&expected.automation_cues)) {
                updated[index].content = Some(now);
                changed = true;
            }
        }
        if !changed {
            continue;
        }
        let arrangement_id = arrangement.id.clone();
        let region = song
            .regions
            .iter_mut()
            .find(|r| r.id == region_id)
            .expect("región");
        let structure = region.structure.as_mut().expect("estructura");
        if let Some(target) = structure
            .arrangements
            .iter_mut()
            .find(|a| a.id == arrangement_id)
        {
            target.blocks = updated;
        }
        let rebuilt = built_for_region(structure, region.start_seconds).map_err(|_| {
            DesktopError::SongStructureLocked {
                region_id: region_id.clone(),
                arrangement_name: structure
                    .applied_arrangement()
                    .map(|a| a.name.clone())
                    .unwrap_or_default(),
            }
        })?;
        let cues = rebuilt.automation_cues.clone();
        let snapshot = song.clone();
        new_cues.retain(|cue| owning_region_id(&snapshot, cue.at_seconds) != Some(region_id.as_str()));
        new_cues.extend(cues);
        write_region_content(song, &region_id, rebuilt);
        touched = true;
    }
    if touched {
        new_cues.sort_by(|left, right| left.at_seconds.total_cmp(&right.at_seconds));
    }
    Ok(touched)
}

#[cfg(test)]
#[path = "structure_guard_tests.rs"]
mod tests;
