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

/// Un anuncio personalizado guarda el nombre de su WAV; cambiarle el tipo a
/// uno de serie lo olvida.
#[test]
fn a_custom_announcement_marker_keeps_its_file_name() {
    use libretracks_core::{MarkerCategory, MarkerKind};
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    session
        .create_section_marker_in_lane(
            12.0,
            Some(MarkerKind::CustomCue),
            None,
            Some("Subir intensidad fuerte".into()),
            None,
            Some("subir_intensidad_fuerte".into()),
            &audio,
        )
        .expect("create");
    let song = song_of(&session);
    let marker = song
        .section_markers
        .iter()
        .find(|marker| marker.kind == MarkerKind::CustomCue)
        .expect("anuncio");
    assert_eq!(marker.cue_name.as_deref(), Some("subir_intensidad_fuerte"));
    assert_eq!(marker.category(), MarkerCategory::Cue);
    let id = marker.id.clone();

    session
        .set_section_marker_kind(&id, MarkerKind::Build, None, Some("ignorado".into()), &audio)
        .expect("retype");
    let song = song_of(&session);
    let marker = song.section_markers.iter().find(|marker| marker.id == id).unwrap();
    assert_eq!(marker.kind, MarkerKind::Build);
    assert!(marker.cue_name.is_none());
}

/// «Desde aquí»: tempo y tono a la vez, un solo paso de deshacer.
#[test]
fn changes_from_here_apply_tempo_and_pitch_in_one_step() {
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    let before = song_of(&session);
    let base_bpm = libretracks_core::effective_bpm_at(&before, 24.0);

    session
        .apply_song_changes_at(24.0, Some(base_bpm / 2.0), Some(3), &audio)
        .expect("apply");
    let song = song_of(&session);
    let region = song.regions.iter().find(|r| r.id == "r2").unwrap();
    assert_eq!(region.transpose_at(24.0 - region.start_seconds), 3);
    assert_eq!(region.transpose_at(10.0 - region.start_seconds), 0);
    close(warp_timeline_seconds_at(&song, 32.0), 40.0, "a la mitad");

    let change_id = region.pitch_changes[0].id.clone();
    session.delete_song_pitch_change(&change_id, &audio).expect("delete");
    assert!(song_of(&session).regions.iter().all(|r| r.pitch_changes.is_empty()));

    session.undo_action(&audio).expect("undo delete");
    session.undo_action(&audio).expect("undo apply");
    assert_eq!(song_of(&session), before, "cada acción es un solo deshacer");
}

/// «Datos de la canción»: tempo, compás y escala de una canción que no
/// arranca en 0, en un solo paso.
#[test]
fn song_info_sets_tempo_signature_and_key_of_a_song() {
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    let before = song_of(&session);
    session
        .set_song_region_info("r2", Some(90.0), Some("6/8".into()), Some(Some("Am".into())), &audio)
        .expect("info");
    let song = song_of(&session);
    let start = song.regions.iter().find(|r| r.id == "r2").unwrap().start_seconds;
    close(libretracks_core::effective_bpm_at(&song, start + 0.5), 90.0, "tempo");
    assert!(song
        .time_signature_markers
        .iter()
        .any(|marker| (marker.start_seconds - start).abs() < 1e-3 && marker.signature == "6/8"));
    assert_eq!(song.regions.iter().find(|r| r.id == "r2").unwrap().key.as_deref(), Some("Am"));
    session.undo_action(&audio).expect("undo");
    assert_eq!(song_of(&session), before);
}

#[test]
fn speed_points_follow_the_original_tempo_in_proportion() {
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    let base_bpm = libretracks_core::effective_bpm_at(&song_of(&session), 8.0);
    session.insert_song_speed_point(24.0, Some(base_bpm + 20.0), &audio).expect("insert");

    // Desde el arranque de la canción (el tempo original) …
    session
        .set_song_speed_bpm(&SpeedPointRef { marker_id: None, region_id: Some("r2".into()) }, base_bpm - 20.0, &audio)
        .expect("original −20");
    let point = |session: &super::DesktopSession| {
        song_of(session)
            .tempo_markers
            .iter()
            .find(|marker| marker.source_bpm.is_some() && (marker.start_seconds - 24.0).abs() < 1e-6)
            .map(|marker| marker.bpm)
            .expect("punto")
    };
    let after_down = (base_bpm + 20.0) * (base_bpm - 20.0) / base_bpm;
    close(point(&session), after_down, "el punto bajó en la misma proporción");

    // … y desde el tempo de la canción: sube 10, el punto sube lo mismo en %.
    session.set_song_region_tempo("r2", base_bpm - 10.0, &audio).expect("original +10");
    close(
        point(&session),
        after_down * (base_bpm - 10.0) / (base_bpm - 20.0),
        "el punto subió en la misma proporción",
    );
}

/// El recorrido completo del carril de tempo, como lo hace el usuario: puntos
/// en cualquier sitio, una rampa entre dos y después estable hasta el
/// siguiente, retocar el tempo de un punto y una rampa desde el arranque.
#[test]
fn the_speed_can_be_controlled_from_start_to_end() {
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    let base = libretracks_core::effective_bpm_at(&song_of(&session), 8.0);
    let view_of = |session: &super::DesktopSession, source: f64| {
        libretracks_core::WarpMap::build(&song_of(session)).view_at_source(source)
    };
    let ratio_at = |session: &super::DesktopSession, source: f64| {
        let map = libretracks_core::WarpMap::build(&song_of(session));
        map.ratio_at_view(map.view_at_source(source))
    };
    let id_at = |session: &super::DesktopSession, source: f64| {
        song_of(session)
            .tempo_markers
            .iter()
            .find(|marker| (marker.start_seconds - source).abs() < 1e-3)
            .map(|marker| marker.id.clone())
            .expect("punto")
    };

    for (source, bpm) in [(16.0, base + 10.0), (24.0, base + 20.0), (32.0, base - 20.0)] {
        let view = view_of(&session, source);
        session.insert_song_speed_point(view, Some(bpm), &audio).expect("punto");
    }
    let p16 = id_at(&session, 16.0);
    session.set_song_tempo_marker_ramp(&p16, true, &audio).expect("rampa");

    let check = |session: &super::DesktopSession, expected: &[(f64, f64)], what: &str| {
        for (source, bpm) in expected {
            let got = ratio_at(session, *source) * base;
            assert!((got - bpm).abs() < 1.0, "{what}: en {source} suena a {got}, se esperaba {bpm}");
        }
    };
    let mid = base + 15.0;
    check(
        &session,
        &[(12.0, base), (16.01, base + 10.0), (20.0, mid), (23.99, base + 20.0), (28.0, base + 20.0), (36.0, base - 20.0)],
        "rampa 16→24 y estable",
    );

    // Subir el punto de llegada: la rampa llega más alto y lo de después sigue
    // estable a ese tempo hasta el siguiente punto.
    let p24 = id_at(&session, 24.0);
    session
        .set_song_speed_bpm(&SpeedPointRef { marker_id: Some(p24), region_id: None }, base + 30.0, &audio)
        .expect("subir 24");
    check(
        &session,
        &[(12.0, base), (20.0, base + 20.0), (23.99, base + 30.0), (28.0, base + 30.0), (36.0, base - 20.0)],
        "llegada más alta",
    );

    // Rampa desde el arranque hasta el primer punto.
    session.set_song_start_ramp("r2", true, &audio).expect("rampa arranque");
    check(
        &session,
        &[(8.01, base), (12.0, base + 5.0), (20.0, base + 20.0), (28.0, base + 30.0), (36.0, base - 20.0)],
        "rampa desde el arranque",
    );

    // Un punto nuevo en medio de lo estable parte el tramo y no cambia nada.
    let view = view_of(&session, 30.0);
    session.insert_song_speed_point(view, None, &audio).expect("punto en medio");
    check(&session, &[(28.0, base + 30.0), (31.0, base + 30.0), (36.0, base - 20.0)], "punto en medio");
    // … y con él otra rampa: de 30 (base+30) a 32 (base-20).
    let p30 = id_at(&session, 30.0);
    session.set_song_tempo_marker_ramp(&p30, true, &audio).expect("rampa 30");
    check(&session, &[(28.0, base + 30.0), (29.99, base + 30.0), (32.01, base - 20.0), (36.0, base - 20.0)], "rampa de bajada");
    let (r30, r31, r32) = (ratio_at(&session, 30.2), ratio_at(&session, 31.0), ratio_at(&session, 31.8));
    assert!(r30 > r31 && r31 > r32, "baja poco a poco: {r30} {r31} {r32}");
}

/// Azul (solo clic) y verde (velocidad): mover un punto azul cambia el clic,
/// pero los puntos verdes y la velocidad de las pistas se quedan igual.
#[test]
fn moving_a_blue_click_point_keeps_the_green_points_and_the_track_speed() {
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    let base = libretracks_core::effective_bpm_at(&song_of(&session), 8.0);
    let view_of = |session: &super::DesktopSession, source: f64| {
        libretracks_core::WarpMap::build(&song_of(session)).view_at_source(source)
    };
    // Verdes en 16 (+10) y 32 (−20), con rampa del primero al segundo.
    for (source, bpm) in [(16.0, base + 10.0), (32.0, base - 20.0)] {
        let view = view_of(&session, source);
        session.insert_song_speed_point(view, Some(bpm), &audio).expect("verde");
    }
    let green16 = song_of(&session)
        .tempo_markers
        .iter()
        .find(|marker| (marker.start_seconds - 16.0).abs() < 1e-3)
        .unwrap()
        .id
        .clone();
    session.set_song_tempo_marker_ramp(&green16, true, &audio).expect("rampa");

    let speeds = |session: &super::DesktopSession| {
        let map = libretracks_core::WarpMap::build(&song_of(session));
        [10.0, 18.0, 24.0, 30.0, 36.0].map(|source| map.ratio_at_view(map.view_at_source(source)))
    };
    let greens = |session: &super::DesktopSession| {
        song_of(session)
            .tempo_markers
            .iter()
            .filter(|marker| marker.source_bpm.is_some())
            .map(|marker| (marker.start_seconds, marker.bpm, marker.source_bpm, marker.ramp))
            .collect::<Vec<_>>()
    };
    let tracks = |session: &super::DesktopSession| {
        let song = song_of(session);
        [4.0, 12.0, 18.0, 24.0, 28.0, 36.0].map(|source| libretracks_core::tempo_automation::track_bpm_at(&song, source))
    };
    let (speed_before, greens_before, tracks_before) = (speeds(&session), greens(&session), tracks(&session));

    // Azul en 12 y en 24 (dentro de la rampa): solo el clic.
    for source in [12.0, 24.0] {
        let view = view_of(&session, source);
        session.set_song_click_tempo_at(view, base + 7.0, &audio).expect("azul");
    }
    let speed_after = speeds(&session);
    for (before, after) in speed_before.iter().zip(speed_after.iter()) {
        assert!((before - after).abs() < 1e-6, "las pistas no cambian: {speed_before:?} → {speed_after:?}");
    }
    assert_eq!(greens(&session), greens_before, "los verdes se quedan igual");
    // La línea verde (el tempo de las pistas) tampoco se mueve; la azul sí.
    let tracks_after = tracks(&session);
    for (before, after) in tracks_before.iter().zip(tracks_after.iter()) {
        assert!((before - after).abs() < 1e-6, "verde quieta: {tracks_before:?} → {tracks_after:?}");
    }
    let click_at_12 = libretracks_core::effective_bpm_at(&song_of(&session), 12.0);
    assert!((click_at_12 - (base + 7.0)).abs() < 1e-6, "{click_at_12}");

    // Mover el verde del arranque mueve también el azul de 12 (en proporción)
    // y la línea verde, sin perder la diferencia entre las dos.
    let region_id = "r2".to_string();
    session
        .set_song_speed_bpm(&SpeedPointRef { marker_id: None, region_id: Some(region_id) }, base * 1.1, &audio)
        .expect("verde del arranque");
    let song = song_of(&session);
    let click = libretracks_core::effective_bpm_at(&song, 12.0);
    let track = libretracks_core::tempo_automation::track_bpm_at(&song, 12.0);
    assert!((click - (base + 7.0) * 1.1).abs() < 0.01, "el azul sigue al verde: {click}");
    assert!((track - base * 1.1).abs() < 0.01, "la verde: {track}");
}
