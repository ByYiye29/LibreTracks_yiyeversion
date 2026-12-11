//! Recortar una canción arrastrando el borde de su barra en la DAW: quitar el
//! silencio del principio o del final de un multitrack.
//!
//! A diferencia de `update_song_region` (que solo cambia dónde empieza o acaba
//! la caja y se niega a dejar audio fuera), recortar CORTA: los clips de la
//! canción se cortan en el borde nuevo y lo que queda fuera se quita, con sus
//! marcas. Después se cierra el hueco: la canción recortada vuelve a empezar
//! donde empezaba y las siguientes se acercan lo mismo (respetando el hueco que
//! ya había entre canciones y cayendo en un tiempo fuerte).
//!
//! La marca de tempo, compás o sección que regía en el nuevo inicio se lleva a
//! ese inicio, para que la canción siga sonando y midiéndose igual. Los
//! cambios de nota y de tono son relativos al inicio y se rebasan como al
//! redimensionar. Una canción con arreglo pasa por `structure_guard` como
//! cualquier otra edición.

use libretracks_core::{source_seconds_at_view, warp_timeline_seconds_at, Song};

use crate::audio::engine::AudioController;
use crate::infra::error::DesktopError;
use crate::models::TransportSnapshot;

use super::{
    clamp_clip_fades, next_downbeat_after_in_view_timeline, refresh_song_duration,
    shift_song_suffix, sort_song_regions, AudioChangeImpact, DesktopSession, UpdatePhase,
};

/// Tolerancia de los bordes (segundos).
const EDGE: f64 = 1e-3;
/// Lo más corta que puede quedar una canción.
const MIN_SONG_SECONDS: f64 = 0.1;

impl DesktopSession {
    /// Recorta la canción `region_id` a `[start_view, end_view]` (segundos de
    /// vista, como los manda el arrastre). Un paso de deshacer.
    pub fn trim_song_region(
        &mut self,
        region_id: &str,
        start_view: f64,
        end_view: f64,
        audio: &AudioController,
    ) -> Result<TransportSnapshot, DesktopError> {
        if !start_view.is_finite() || !end_view.is_finite() {
            return Err(DesktopError::AudioCommand(
                "los bordes de la canción deben ser números".into(),
            ));
        }
        let mut song = self
            .engine
            .song()
            .cloned()
            .ok_or(DesktopError::NoSongLoaded)?;
        let new_start = source_seconds_at_view(&song, start_view);
        let new_end = source_seconds_at_view(&song, end_view);
        if !trim_song(&mut song, region_id, new_start, new_end)? {
            return Ok(self.snapshot());
        }
        refresh_song_duration(&mut song);
        audio.update_live_song_regions(&song)?;
        // Cambian clips (se cortan y se quitan): como dividir clips.
        self.persist_song_update_carrying_cues(
            song,
            audio,
            AudioChangeImpact::StructureRebuild,
            true,
            UpdatePhase::Commit,
        )?;
        Ok(self.snapshot())
    }
}

/// Recorta la canción a `[new_start, new_end]` (segundos de la grabación) y
/// cierra el hueco. `false` si no había nada que recortar.
pub(super) fn trim_song(
    song: &mut Song,
    region_id: &str,
    new_start: f64,
    new_end: f64,
) -> Result<bool, DesktopError> {
    let region = song
        .regions
        .iter()
        .find(|region| region.id == region_id)
        .cloned()
        .ok_or_else(|| DesktopError::RegionNotFound(region_id.to_string()))?;
    let (old_start, old_end) = (region.start_seconds, region.end_seconds);
    let new_start = new_start.clamp(old_start, old_end);
    let new_end = new_end.clamp(old_start, old_end);
    if new_end - new_start < MIN_SONG_SECONDS {
        return Err(DesktopError::AudioCommand(
            "la canción quedaría demasiado corta".into(),
        ));
    }
    let cut_start = new_start - old_start;
    let cut_end = old_end - new_end;
    if cut_start <= EDGE && cut_end <= EDGE {
        return Ok(false);
    }

    // El hueco que había hasta la canción siguiente: se respeta al acercarla.
    let next_gap = song
        .regions
        .iter()
        .filter(|other| other.id != region_id && other.start_seconds >= old_end - EDGE)
        .map(|other| other.start_seconds - old_end)
        .min_by(f64::total_cmp)
        .map(|gap| gap.max(0.0));

    let inside = |position: f64| position >= old_start - EDGE && position < old_end;
    let keep = |start: f64, end: f64| end > new_start + EDGE && start < new_end - EDGE;

    // Clips de audio: cortados en los bordes nuevos; lo de fuera se va.
    song.clips.retain_mut(|clip| {
        if !inside(clip.timeline_start_seconds) {
            return true;
        }
        let end = clip.timeline_start_seconds + clip.duration_seconds;
        if !keep(clip.timeline_start_seconds, end) {
            return false;
        }
        if clip.timeline_start_seconds < new_start {
            let cut = new_start - clip.timeline_start_seconds;
            clip.timeline_start_seconds = new_start;
            clip.source_start_seconds += cut;
            clip.duration_seconds -= cut;
            clip.fade_in_seconds = None;
        }
        if end > new_end {
            clip.duration_seconds = new_end - clip.timeline_start_seconds;
            clip.fade_out_seconds = None;
        }
        clamp_clip_fades(clip);
        true
    });
    song.video_clips.retain_mut(|clip| {
        if !inside(clip.timeline_start_seconds) {
            return true;
        }
        let end = clip.timeline_start_seconds + clip.duration_seconds;
        if !keep(clip.timeline_start_seconds, end) {
            return false;
        }
        if clip.timeline_start_seconds < new_start {
            let cut = new_start - clip.timeline_start_seconds;
            clip.timeline_start_seconds = new_start;
            clip.source_start_seconds += cut;
            clip.duration_seconds -= cut;
            clip.fade_in_seconds = None;
        }
        if end > new_end {
            clip.duration_seconds = new_end - clip.timeline_start_seconds;
            clip.fade_out_seconds = None;
        }
        true
    });
    // MIDI: los eventos que caen fuera se quitan; el clip que empezaba antes
    // del nuevo inicio arranca en él.
    song.midi_clips.retain_mut(|clip| {
        if !inside(clip.timeline_start_seconds) {
            return true;
        }
        let start = clip.timeline_start_seconds;
        let shift = (new_start - start).max(0.0);
        clip.events.retain(|event| {
            let at = start + event.at_seconds;
            at >= new_start - EDGE && at < new_end - EDGE
        });
        for event in &mut clip.events {
            event.at_seconds = (event.at_seconds - shift).max(0.0);
        }
        clip.timeline_start_seconds = start + shift;
        clip.timeline_start_seconds < new_end - EDGE && !clip.events.is_empty()
    });

    trim_markers(
        &mut song.tempo_markers,
        |marker| marker.start_seconds,
        |marker, at| marker.start_seconds = at,
        (old_start, old_end),
        (new_start, new_end),
    );
    trim_markers(
        &mut song.time_signature_markers,
        |marker| marker.start_seconds,
        |marker, at| marker.start_seconds = at,
        (old_start, old_end),
        (new_start, new_end),
    );
    trim_markers(
        &mut song.section_markers,
        |marker| marker.start_seconds,
        |marker, at| marker.start_seconds = at,
        (old_start, old_end),
        (new_start, new_end),
    );

    // La caja nueva; nota y tono, relativos al inicio, se rebasan.
    if let Some(target) = song.regions.iter_mut().find(|r| r.id == region_id) {
        target.start_seconds = new_start;
        target.end_seconds = new_end;
        target.rebase_key_changes(old_start);
        target.rebase_pitch_changes(old_start);
    }

    // Se cierra el hueco del principio: la canción vuelve a empezar donde
    // empezaba y todo lo que viene detrás se acerca lo mismo.
    if cut_start > EDGE {
        shift_song_suffix(song, new_start, -cut_start);
    }
    // Y el del final: la siguiente canción, con el mismo hueco que tenía, en
    // el primer tiempo fuerte (nunca se aleja).
    let song_end = old_start + (new_end - new_start);
    if let Some(gap) = next_gap {
        let next_start = song
            .regions
            .iter()
            .filter(|other| other.id != region_id && other.start_seconds >= song_end - EDGE)
            .map(|other| other.start_seconds)
            .min_by(f64::total_cmp);
        if let Some(next_start) = next_start {
            let target_view = warp_timeline_seconds_at(song, song_end + gap);
            let downbeat_view = next_downbeat_after_in_view_timeline(song, target_view - 1e-6);
            let desired = source_seconds_at_view(song, downbeat_view).max(song_end);
            let delta = desired - next_start;
            if delta < -EDGE {
                shift_song_suffix(song, next_start, delta);
            }
        }
    }
    sort_song_regions(&mut song.regions);
    Ok(true)
}

/// Las marcas de la canción fuera de `[new_start, new_end)` se quitan, salvo
/// la última antes del nuevo inicio, que se lleva a él (es la que rige ahí).
fn trim_markers<T>(
    markers: &mut Vec<T>,
    position: impl Fn(&T) -> f64,
    set_position: impl Fn(&mut T, f64),
    (old_start, old_end): (f64, f64),
    (new_start, new_end): (f64, f64),
) {
    let inside = |at: f64| at >= old_start - EDGE && at < old_end;
    let at_new_start = markers.iter().any(|marker| {
        let at = position(marker);
        inside(at) && (at - new_start).abs() <= EDGE
    });
    let governing = if at_new_start {
        None
    } else {
        markers
            .iter()
            .enumerate()
            .filter(|(_, marker)| inside(position(marker)) && position(marker) < new_start - EDGE)
            .max_by(|(_, a), (_, b)| position(a).total_cmp(&position(b)))
            .map(|(index, _)| index)
    };
    let mut index = 0;
    markers.retain_mut(|marker| {
        let current = index;
        index += 1;
        let at = position(marker);
        if !inside(at) {
            return true;
        }
        if Some(current) == governing {
            set_position(marker, new_start);
            return true;
        }
        at >= new_start - EDGE && at < new_end - EDGE
    });
    markers.sort_by(|a, b| position(a).total_cmp(&position(b)));
}

#[cfg(test)]
#[path = "song_trim_tests.rs"]
mod tests;
