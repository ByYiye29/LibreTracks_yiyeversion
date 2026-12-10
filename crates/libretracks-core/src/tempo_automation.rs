//! Edición de la automatización de tempo: marcas que cambian la velocidad del
//! audio (`TempoMarker::source_bpm`), como los puntos de la envolvente de
//! tempo de Ableton.
//!
//! Lo que el usuario mueve es el tempo que SUENA en un punto; la grabación no
//! cambia. Por eso, tras cualquier edición, las marcas que solo describen la
//! grabación (sin `source_bpm`) se recolocan para seguir diciendo el mismo
//! tempo grabado: su `bpm` (el que suena) pasa a ser `tempo grabado × ritmo`.
//! Sin eso, bajar la velocidad de un verso haría que la marca del coro (que
//! describe un cambio de tempo grabado) «acelerase» lo que viene detrás.
//!
//! Todas las posiciones son segundos de FUENTE (los guardados).

use std::collections::HashMap;

use crate::model::{PitchChange, Song, SongRegion, TempoMarker};
use crate::warp::effective_bpm_at;
use crate::warp_map::WarpMap;

const EPS: f64 = 0.0001;
pub const MIN_TEMPO_BPM: f64 = 20.0;
pub const MAX_TEMPO_BPM: f64 = 300.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpeedEditError {
    /// El punto no cae dentro de ninguna canción (región): fuera de ellas el
    /// audio no se estira.
    OutsideSong,
    /// El tempo pedido (o uno que habría que recolocar) sale de 20–300 BPM.
    BpmOutOfRange,
    MarkerNotFound,
    /// Los semitonos pedidos salen del rango que admite el motor.
    SemitonesOutOfRange,
}

/// La canción (región) que contiene ese segundo de fuente.
pub fn region_index_at(song: &Song, source_seconds: f64) -> Option<usize> {
    song.regions.iter().position(|region| {
        region.end_seconds > region.start_seconds
            && source_seconds >= region.start_seconds - EPS
            && source_seconds < region.end_seconds - EPS
    })
}

fn in_region(region: &SongRegion, seconds: f64) -> bool {
    seconds > region.start_seconds + EPS && seconds < region.end_seconds - EPS
}

fn bpm_in_range(bpm: f64) -> bool {
    bpm.is_finite() && (MIN_TEMPO_BPM..=MAX_TEMPO_BPM).contains(&bpm)
}

fn sort_markers(song: &mut Song) {
    song.tempo_markers
        .sort_by(|a, b| a.start_seconds.total_cmp(&b.start_seconds));
}

/// Tempo que suena y tempo grabado en ese punto.
pub fn tempos_at(song: &Song, source_seconds: f64) -> (f64, f64) {
    WarpMap::build(song).tempos_at_source(song, source_seconds)
}

/// Tempo de las PISTAS (la línea verde del carril) en ese segundo de fuente:
/// el del clic por la proporción que anotó «ajustar el clic»
/// (`TempoMarker::track_ratio`) en la marca que rige ahí. Sin correcciones del
/// clic, el mismo tempo del clic. En una rampa, recta entre sus dos puntos.
pub fn track_bpm_at(song: &Song, source_seconds: f64) -> f64 {
    let click = effective_bpm_at(song, source_seconds);
    let Some(index) = region_index_at(song, source_seconds) else {
        return click;
    };
    let region = &song.regions[index];
    let mut markers: Vec<&TempoMarker> = song
        .tempo_markers
        .iter()
        .filter(|marker| {
            marker.start_seconds >= region.start_seconds - EPS
                && marker.start_seconds < region.end_seconds - EPS
        })
        .collect();
    markers.sort_by(|a, b| a.start_seconds.total_cmp(&b.start_seconds));
    let Some(position) = markers
        .iter()
        .rposition(|marker| marker.start_seconds <= source_seconds + EPS)
    else {
        return click;
    };
    let governing = markers[position];
    let track = |marker: &TempoMarker| marker.bpm * marker.track_ratio.unwrap_or(1.0);
    match markers.get(position + 1) {
        Some(next) if governing.ramp && next.start_seconds > governing.start_seconds + EPS => {
            let fraction = ((source_seconds - governing.start_seconds)
                / (next.start_seconds - governing.start_seconds))
                .clamp(0.0, 1.0);
            track(governing) + (track(next) - track(governing)) * fraction
        }
        _ if governing.ramp => click * governing.track_ratio.unwrap_or(1.0),
        _ => track(governing),
    }
}

/// Activa el warp de la región si no lo tenía, con el tempo de su arranque
/// como tempo original: no cambia nada de lo que suena, pero a partir de ahí
/// el audio puede estirarse.
fn ensure_region_warp(song: &mut Song, index: usize) {
    let start = song.regions[index].start_seconds;
    let bpm = effective_bpm_at(song, start);
    let region = &mut song.regions[index];
    let has_source = region
        .warp_source_bpm
        .is_some_and(|value| value.is_finite() && value > 0.0);
    if region.warp_enabled && has_source {
        return;
    }
    region.warp_enabled = true;
    if !has_source {
        region.warp_source_bpm = Some(bpm);
    }
}

/// Tempo grabado de cada marca descriptiva de la región, para conservarlo.
fn recorded_tempos(song: &Song, region: &SongRegion) -> HashMap<String, f64> {
    let map = WarpMap::build(song);
    song.tempo_markers
        .iter()
        .filter(|marker| marker.source_bpm.is_none() && in_region(region, marker.start_seconds))
        .map(|marker| {
            let (_, recorded) = map.tempos_at_source(song, marker.start_seconds);
            (marker.id.clone(), recorded)
        })
        .collect()
}

/// Recoloca las marcas descriptivas para que conserven su tempo grabado con
/// el ritmo que rige ahora antes de cada una. En orden: el ritmo de una
/// depende solo de las anteriores.
fn retarget_describing_markers(
    song: &mut Song,
    region_id: &str,
    recorded: &HashMap<String, f64>,
) -> Result<(), SpeedEditError> {
    sort_markers(song);
    let Some(region) = song.regions.iter().find(|region| region.id == region_id).cloned() else {
        return Ok(());
    };
    let ids: Vec<String> = song
        .tempo_markers
        .iter()
        .filter(|marker| marker.source_bpm.is_none() && in_region(&region, marker.start_seconds))
        .map(|marker| marker.id.clone())
        .collect();
    for id in ids {
        let Some(&recorded_bpm) = recorded.get(&id) else {
            continue;
        };
        let Some(position) = song.tempo_markers.iter().position(|marker| marker.id == id) else {
            continue;
        };
        let at = song.tempo_markers[position].start_seconds;
        // El ritmo que rige justo antes de la marca.
        let map = WarpMap::build(song);
        let view = map.view_at_source(at);
        let before = (view - 1e-6).max(0.0);
        let ratio = map.ratio_at_view(before);
        let bpm = recorded_bpm * ratio;
        if !bpm_in_range(bpm) {
            return Err(SpeedEditError::BpmOutOfRange);
        }
        song.tempo_markers[position].bpm = bpm;
    }
    Ok(())
}

/// La canción siguiente conserva su tempo: si lo heredaba (sin marca en su
/// arranque), se le fija una con el que tenía. Como `scale_region_tempo`.
fn pin_next_region_tempo(song: &mut Song, region: &SongRegion, new_id: &dyn Fn(&str) -> String) {
    let next_start = song
        .regions
        .iter()
        .map(|other| other.start_seconds)
        .filter(|start| *start >= region.end_seconds - EPS)
        .fold(f64::INFINITY, f64::min);
    if !next_start.is_finite()
        || song
            .tempo_markers
            .iter()
            .any(|marker| (marker.start_seconds - next_start).abs() < EPS)
    {
        return;
    }
    let bpm = effective_bpm_at(song, next_start);
    song.tempo_markers.push(TempoMarker {
        id: new_id("next"),
        start_seconds: next_start,
        bpm,
        ramp: false,
        source_bpm: None,
        track_ratio: None,
    });
    sort_markers(song);
}

/// Crea (o convierte) una marca de velocidad en ese punto SIN cambiar lo que
/// suena: su tempo grabado es el que la grabación tiene ahí. Devuelve su id.
/// En el arranque de una canción no hace falta marca: devuelve `None` (ese
/// punto se edita con `set_speed_bpm` igual).
pub fn insert_speed_marker(
    song: &mut Song,
    source_seconds: f64,
    new_id: &dyn Fn(&str) -> String,
) -> Result<Option<String>, SpeedEditError> {
    let index = region_index_at(song, source_seconds).ok_or(SpeedEditError::OutsideSong)?;
    ensure_region_warp(song, index);
    let region = song.regions[index].clone();
    if source_seconds <= region.start_seconds + EPS {
        return Ok(None);
    }
    let (target, recorded) = tempos_at(song, source_seconds);
    if let Some(existing) = song
        .tempo_markers
        .iter_mut()
        .find(|marker| (marker.start_seconds - source_seconds).abs() < EPS)
    {
        if existing.source_bpm.is_none() {
            existing.source_bpm = Some(recorded);
        }
        return Ok(Some(existing.id.clone()));
    }
    if !bpm_in_range(target) {
        return Err(SpeedEditError::BpmOutOfRange);
    }
    // Una marca dentro de una rampa la parte en dos y sigue la línea.
    let ramp = crate::tempo_ramp::tempo_span_at(song, source_seconds).is_ramp();
    // Ni el clic ni el tempo de las pistas cambian aquí: hereda la diferencia
    // entre las dos líneas que hubiera.
    let track_ratio = Some(track_bpm_at(song, source_seconds) / target)
        .filter(|ratio| ratio.is_finite() && *ratio > 0.0 && (ratio - 1.0).abs() > 1e-6);
    let id = new_id("speed");
    song.tempo_markers.push(TempoMarker {
        id: id.clone(),
        start_seconds: source_seconds,
        bpm: target,
        ramp,
        source_bpm: Some(recorded),
        track_ratio,
    });
    sort_markers(song);
    Ok(Some(id))
}

/// Pone a `bpm` el tempo que suena desde ese punto: una marca de velocidad
/// existente o el arranque de una canción. El audio cambia de velocidad hasta
/// la siguiente marca de velocidad; las marcas descriptivas de por medio se
/// recolocan y la canción siguiente conserva su tempo.
pub fn set_speed_bpm(
    song: &mut Song,
    source_seconds: f64,
    bpm: f64,
    new_id: &dyn Fn(&str) -> String,
) -> Result<(), SpeedEditError> {
    if !bpm_in_range(bpm) {
        return Err(SpeedEditError::BpmOutOfRange);
    }
    let index = region_index_at(song, source_seconds).ok_or(SpeedEditError::OutsideSong)?;
    ensure_region_warp(song, index);
    let region = song.regions[index].clone();
    let recorded = recorded_tempos(song, &region);
    pin_next_region_tempo(song, &region, new_id);

    let at_start = source_seconds <= region.start_seconds + EPS;
    let at = if at_start { region.start_seconds } else { source_seconds };
    if let Some(marker) = song
        .tempo_markers
        .iter_mut()
        .find(|marker| (marker.start_seconds - at).abs() < EPS)
    {
        marker.bpm = bpm;
    } else if at_start && at <= EPS {
        song.bpm = bpm;
    } else if at_start {
        song.tempo_markers.push(TempoMarker {
            id: new_id("start"),
            start_seconds: at,
            bpm,
            ramp: false,
            source_bpm: None,
            track_ratio: None,
        });
    } else {
        return Err(SpeedEditError::MarkerNotFound);
    }
    retarget_describing_markers(song, &region.id, &recorded)
}

/// Los puntos de velocidad van ligados al tempo original de su canción: si el
/// arranque de una canción pasa a sonar más rápido o más lento (de `previous`
/// a `song`), cada punto de velocidad de dentro cambia en la misma proporción
/// (de 100 a 110 es un 10 %: un punto en 80 pasa a 88), sin salir de 20–300 BPM. Los puntos creados después
/// también siguen la regla, porque se aplica en cada cambio del original.
/// Las marcas que solo describen la grabación no se tocan: siguen a la
/// velocidad que suena, como siempre.
pub fn follow_original_tempo(
    previous: &Song,
    song: &mut Song,
    new_id: &dyn Fn(&str) -> String,
) -> Result<(), SpeedEditError> {
    let regions: Vec<SongRegion> = song.regions.clone();
    for region in regions {
        let Some(before) = previous.regions.iter().find(|candidate| candidate.id == region.id) else {
            continue;
        };
        let old_start = effective_bpm_at(previous, before.start_seconds);
        let ratio = effective_bpm_at(song, region.start_seconds) / old_start;
        if !ratio.is_finite() || old_start <= 0.0 || (ratio - 1.0).abs() < 1e-9 {
            continue;
        }
        let points: Vec<(f64, f64)> = previous
            .tempo_markers
            .iter()
            .filter(|marker| marker.source_bpm.is_some() && in_region(before, marker.start_seconds))
            .map(|marker| (marker.start_seconds, marker.bpm))
            .collect();
        for (at, bpm) in points {
            let target = (bpm * ratio).clamp(MIN_TEMPO_BPM, MAX_TEMPO_BPM);
            let current = song
                .tempo_markers
                .iter()
                .find(|marker| (marker.start_seconds - at).abs() < EPS)
                .map(|marker| marker.bpm);
            if current.is_some_and(|value| (value - target).abs() < 1e-6) {
                continue;
            }
            set_speed_bpm(song, at, target, new_id)?;
        }
    }
    Ok(())
}

/// Enciende o apaga la rampa de una marca de tempo. En un punto de velocidad
/// es una rampa de VELOCIDAD: el audio pasa poco a poco de su tempo al del
/// siguiente punto de velocidad, aunque haya marcas que describen la
/// grabación por medio (esas marcas pasan a deslizar con ella y se recolocan
/// para conservar su tempo grabado). En una marca descriptiva, como siempre:
/// solo el clic (la grabación ya acelera ahí).
pub fn set_marker_ramp(song: &mut Song, marker_id: &str, ramp: bool) -> Result<(), SpeedEditError> {
    let marker = song
        .tempo_markers
        .iter()
        .find(|marker| marker.id == marker_id)
        .cloned()
        .ok_or(SpeedEditError::MarkerNotFound)?;
    let region = song
        .regions
        .iter()
        .find(|region| in_region(region, marker.start_seconds))
        .cloned();
    let speed_point = marker.source_bpm.is_some_and(|bpm| bpm.is_finite() && bpm > 0.0);
    let (Some(region), true) = (region, speed_point) else {
        if let Some(found) = song.tempo_markers.iter_mut().find(|m| m.id == marker_id) {
            found.ramp = ramp;
        }
        return Ok(());
    };
    let recorded = recorded_tempos(song, &region);
    let inside = crate::warp_map::describing_markers_in_speed_ramp(song, marker_id);
    for candidate in song.tempo_markers.iter_mut() {
        if candidate.id == marker_id || inside.contains(&candidate.id) {
            candidate.ramp = ramp;
        }
    }
    retarget_describing_markers(song, &region.id, &recorded)
}

/// Rampa de velocidad desde el ARRANQUE de una canción hasta su primer punto
/// de velocidad: el audio pasa poco a poco del tempo con el que arranca al de
/// ese punto (lo que hace `set_marker_ramp` desde un punto de velocidad, pero
/// el arranque no es una marca de velocidad). La rampa se guarda en la marca
/// de tempo del arranque; si no la hay, se crea con el tempo que suena ahí.
/// Las marcas que describen la grabación de por medio deslizan con ella.
pub fn set_region_start_ramp(
    song: &mut Song,
    region_id: &str,
    ramp: bool,
    new_id: &dyn Fn(&str) -> String,
) -> Result<(), SpeedEditError> {
    let index = song
        .regions
        .iter()
        .position(|region| region.id == region_id)
        .ok_or(SpeedEditError::OutsideSong)?;
    ensure_region_warp(song, index);
    let region = song.regions[index].clone();
    let recorded = recorded_tempos(song, &region);
    let start = region.start_seconds;
    let bpm = effective_bpm_at(song, start);
    match song
        .tempo_markers
        .iter_mut()
        .find(|marker| (marker.start_seconds - start).abs() < EPS)
    {
        Some(marker) => marker.ramp = ramp,
        None => {
            if !bpm_in_range(bpm) {
                return Err(SpeedEditError::BpmOutOfRange);
            }
            song.tempo_markers.push(TempoMarker {
                id: new_id("start"),
                start_seconds: start,
                bpm,
                ramp,
                source_bpm: None,
                track_ratio: None,
            });
            sort_markers(song);
        }
    }
    // Las marcas descriptivas hasta el primer punto de velocidad deslizan con
    // la rampa (o dejan de hacerlo).
    let mut inside: Vec<(f64, String, bool)> = song
        .tempo_markers
        .iter()
        .filter(|marker| in_region(&region, marker.start_seconds))
        .map(|marker| {
            (
                marker.start_seconds,
                marker.id.clone(),
                marker.source_bpm.is_some_and(|value| value.is_finite() && value > 0.0),
            )
        })
        .collect();
    inside.sort_by(|a, b| a.0.total_cmp(&b.0));
    let sliding: Vec<String> = inside
        .iter()
        .take_while(|(_, _, speed)| !speed)
        .map(|(_, id, _)| id.clone())
        .collect();
    if inside.iter().any(|(_, _, speed)| *speed) {
        for marker in song.tempo_markers.iter_mut() {
            if sliding.contains(&marker.id) {
                marker.ramp = ramp;
            }
        }
    }
    retarget_describing_markers(song, &region.id, &recorded)
}

/// Quita el cambio de velocidad de una marca: vuelve a describir la
/// grabación y el audio sigue al ritmo que traía. Su tempo grabado se
/// conserva (su `bpm` se recoloca como el de cualquier marca descriptiva).
pub fn clear_speed_marker(song: &mut Song, marker_id: &str) -> Result<(), SpeedEditError> {
    let position = song
        .tempo_markers
        .iter()
        .position(|marker| marker.id == marker_id)
        .ok_or(SpeedEditError::MarkerNotFound)?;
    let at = song.tempo_markers[position].start_seconds;
    let Some(index) = region_index_at(song, at) else {
        song.tempo_markers[position].source_bpm = None;
        return Ok(());
    };
    let region = song.regions[index].clone();
    let mut recorded = recorded_tempos(song, &region);
    let (_, own_recorded) = tempos_at(song, at);
    recorded.insert(marker_id.to_string(), own_recorded);
    song.tempo_markers[position].source_bpm = None;
    retarget_describing_markers(song, &region.id, &recorded)
}

/// Borra una marca de velocidad: el tramo que gobernaba pasa a sonar como el
/// anterior. Las marcas descriptivas conservan su tempo grabado.
pub fn delete_speed_marker(song: &mut Song, marker_id: &str) -> Result<(), SpeedEditError> {
    let position = song
        .tempo_markers
        .iter()
        .position(|marker| marker.id == marker_id)
        .ok_or(SpeedEditError::MarkerNotFound)?;
    let at = song.tempo_markers[position].start_seconds;
    let region = region_index_at(song, at).map(|index| song.regions[index].clone());
    let recorded = region
        .as_ref()
        .map(|region| recorded_tempos(song, region))
        .unwrap_or_default();
    song.tempo_markers.remove(position);
    match region {
        Some(region) => retarget_describing_markers(song, &region.id, &recorded),
        None => Ok(()),
    }
}

/// Mueve una marca de velocidad a otro punto de su canción. Conserva el tempo
/// que suena desde ella; su tempo grabado pasa a ser el de la grabación en el
/// punto nuevo (la grabación no se mueve).
pub fn move_speed_marker(
    song: &mut Song,
    marker_id: &str,
    to_source_seconds: f64,
) -> Result<(), SpeedEditError> {
    let position = song
        .tempo_markers
        .iter()
        .position(|marker| marker.id == marker_id)
        .ok_or(SpeedEditError::MarkerNotFound)?;
    let marker = song.tempo_markers[position].clone();
    if marker.source_bpm.is_none() {
        return Err(SpeedEditError::MarkerNotFound);
    }
    let from = region_index_at(song, marker.start_seconds).ok_or(SpeedEditError::OutsideSong)?;
    let to = region_index_at(song, to_source_seconds).ok_or(SpeedEditError::OutsideSong)?;
    if from != to || to_source_seconds <= song.regions[to].start_seconds + EPS {
        return Err(SpeedEditError::OutsideSong);
    }
    let region = song.regions[to].clone();
    let recorded = recorded_tempos(song, &region);
    // La grabación en el punto nuevo, sin esta marca (y con las descriptivas
    // ya recolocadas sin ella).
    song.tempo_markers.remove(position);
    retarget_describing_markers(song, &region.id, &recorded)?;
    let (_, recorded_there) = tempos_at(song, to_source_seconds);
    song.tempo_markers.push(TempoMarker {
        start_seconds: to_source_seconds,
        source_bpm: marker.source_bpm.map(|_| recorded_there),
        ..marker
    });
    sort_markers(song);
    retarget_describing_markers(song, &region.id, &recorded)
}

/// Pone un cambio de tono audible en ese punto: desde ahí la canción suena a
/// `semitones` (transposición total), sin cambiar de velocidad. En el
/// arranque de la canción cambia su transposición entera. Activa el warp si
/// hacía falta. Devuelve el id del cambio (`None` en el arranque).
pub fn set_pitch_change(
    song: &mut Song,
    source_seconds: f64,
    semitones: i32,
    new_id: &dyn Fn(&str) -> String,
) -> Result<Option<String>, SpeedEditError> {
    if !(crate::validation::MIN_TRANSPOSE_SEMITONES..=crate::validation::MAX_TRANSPOSE_SEMITONES)
        .contains(&semitones)
    {
        return Err(SpeedEditError::SemitonesOutOfRange);
    }
    let index = region_index_at(song, source_seconds).ok_or(SpeedEditError::OutsideSong)?;
    ensure_region_warp(song, index);
    let region = &mut song.regions[index];
    let offset = source_seconds - region.start_seconds;
    if offset <= EPS {
        region.transpose_semitones = semitones;
        return Ok(None);
    }
    if let Some(existing) = region
        .pitch_changes
        .iter_mut()
        .find(|change| (change.offset_seconds - offset).abs() < EPS)
    {
        existing.semitones = semitones;
        return Ok(Some(existing.id.clone()));
    }
    let id = new_id("pitch");
    region.pitch_changes.push(PitchChange {
        id: id.clone(),
        offset_seconds: offset,
        semitones,
    });
    region
        .pitch_changes
        .sort_by(|a, b| a.offset_seconds.total_cmp(&b.offset_seconds));
    Ok(Some(id))
}

/// Cambia un cambio de tono existente: sus semitonos y/o su posición (dentro
/// de su canción, sin pasar a otra). Para el carril de tono.
pub fn update_pitch_change(
    song: &mut Song,
    change_id: &str,
    semitones: Option<i32>,
    to_source_seconds: Option<f64>,
) -> Result<(), SpeedEditError> {
    if let Some(semitones) = semitones {
        if !(crate::validation::MIN_TRANSPOSE_SEMITONES..=crate::validation::MAX_TRANSPOSE_SEMITONES)
            .contains(&semitones)
        {
            return Err(SpeedEditError::SemitonesOutOfRange);
        }
    }
    let region = song
        .regions
        .iter_mut()
        .find(|region| region.pitch_changes.iter().any(|c| c.id == change_id))
        .ok_or(SpeedEditError::MarkerNotFound)?;
    let length = region.end_seconds - region.start_seconds;
    let start = region.start_seconds;
    let change = region
        .pitch_changes
        .iter_mut()
        .find(|c| c.id == change_id)
        .ok_or(SpeedEditError::MarkerNotFound)?;
    if let Some(semitones) = semitones {
        change.semitones = semitones;
    }
    if let Some(at) = to_source_seconds {
        let offset = at - start;
        if offset <= EPS || offset >= length - EPS {
            return Err(SpeedEditError::OutsideSong);
        }
        change.offset_seconds = offset;
    }
    region
        .pitch_changes
        .sort_by(|a, b| a.offset_seconds.total_cmp(&b.offset_seconds));
    Ok(())
}

/// Borra un cambio de tono: desde ahí vuelve a sonar el tono anterior.
pub fn delete_pitch_change(song: &mut Song, change_id: &str) -> Result<(), SpeedEditError> {
    for region in &mut song.regions {
        if let Some(position) = region.pitch_changes.iter().position(|c| c.id == change_id) {
            region.pitch_changes.remove(position);
            return Ok(());
        }
    }
    Err(SpeedEditError::MarkerNotFound)
}

#[cfg(test)]
#[path = "tempo_automation_tests.rs"]
mod tests;
