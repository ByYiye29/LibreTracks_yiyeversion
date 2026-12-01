//! Puntos de velocidad (`tempo_automation.rs`) a través de la sesión, como los
//! manda el carril de tempo: posiciones en VISTA, un paso de deshacer cada uno.
//!
//! Fixture de `song_structure_tests`: 120 BPM 4/4, canción r2 de 8 a 40 y la
//! marca de tempo t2 en 8. Sin warp: al principio vista = fuente.

use libretracks_core::warp_timeline_seconds_at;

use super::song_structure::tests::{base_song, close, session_with, song_of};
use super::SpeedPointRef;
use crate::audio::engine::AudioController;

#[test]
fn a_speed_point_slows_the_song_from_there_and_undoes_in_one_step() {
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    let before = song_of(&session);
    let base_bpm = libretracks_core::effective_bpm_at(&before, 24.0);

    session
        .insert_song_speed_point(24.0, Some(base_bpm / 2.0), &audio)
        .expect("insert");

    let song = song_of(&session);
    let point = song
        .tempo_markers
        .iter()
        .find(|marker| marker.source_bpm.is_some())
        .expect("punto de velocidad");
    close(point.start_seconds, 24.0, "en su sitio");
    close(point.bpm, base_bpm / 2.0, "suena a la mitad");
    close(point.source_bpm.unwrap(), base_bpm, "grabado al tempo de siempre");
    assert!(song.regions.iter().find(|r| r.id == "r2").unwrap().warp_enabled);
    // 8 s grabados desde el punto duran 16.
    close(warp_timeline_seconds_at(&song, 32.0), 40.0, "estirado");

    session.undo_action(&audio).expect("undo");
    assert_eq!(song_of(&session), before, "un solo deshacer lo devuelve todo");
}

#[test]
fn changing_a_point_by_reference_changes_the_speed() {
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    let base_bpm = libretracks_core::effective_bpm_at(&song_of(&session), 24.0);
    session.insert_song_speed_point(24.0, None, &audio).expect("insert");
    let id = song_of(&session)
        .tempo_markers
        .iter()
        .find(|marker| marker.source_bpm.is_some())
        .expect("punto")
        .id
        .clone();

    session
        .set_song_speed_bpm(
            &SpeedPointRef { marker_id: Some(id.clone()), region_id: None },
            base_bpm * 2.0,
            &audio,
        )
        .expect("set");
    // Al doble: 8 s grabados duran 4.
    close(warp_timeline_seconds_at(&song_of(&session), 32.0), 28.0, "acelerado");

    // Quitarle la velocidad devuelve el ritmo de antes.
    session.set_song_tempo_marker_speed(&id, false, &audio).expect("clear");
    close(warp_timeline_seconds_at(&song_of(&session), 32.0), 32.0, "como se grabó");
}

#[test]
fn outside_a_song_there_is_nothing_to_stretch() {
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    assert!(session.insert_song_speed_point(500.0, Some(90.0), &audio).is_err());
}
