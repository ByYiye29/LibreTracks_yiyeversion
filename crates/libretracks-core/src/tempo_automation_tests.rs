use super::*;
use crate::model::{Song, SongMaster, SongRegion, TempoMarker};
use crate::warp::{source_seconds_at_view, warp_timeline_seconds_at};
use crate::warp_map::{region_has_tempo_automation, WarpMap};

fn song(bpm: f64, tempo_markers: Vec<TempoMarker>, regions: Vec<SongRegion>) -> Song {
    Song {
        id: "s".into(),
        title: "S".into(),
        artist: None,
        key: None,
        bpm,
        time_signature: "4/4".into(),
        duration_seconds: 600.0,
        tempo_markers,
        time_signature_markers: vec![],
        regions,
        tracks: vec![],
        clips: vec![],
        midi_clips: vec![],
        video_clips: vec![],
        section_markers: vec![],
    }
}

fn region(id: &str, start: f64, end: f64, warp_source_bpm: Option<f64>) -> SongRegion {
    SongRegion {
        drum_loop: None,
        lyrics: None,
        key_changes: Vec::new(),
        id: id.into(),
        name: id.into(),
        start_seconds: start,
        end_seconds: end,
        transpose_semitones: 0,
        warp_enabled: warp_source_bpm.is_some(),
        warp_source_bpm,
        key: None,
        master: SongMaster::default(),
        compact_column_width_rem: None,
        chart: None,
        cover_image: None,
        voice_guide_count_style: None,
        structure: None,
    }
}

fn tempo(at: f64, bpm: f64) -> TempoMarker {
    TempoMarker {
        id: format!("t{at}"),
        start_seconds: at,
        bpm,
        ramp: false,
        source_bpm: None,
    }
}

fn ids(kind: &str) -> String {
    format!("tempo_{kind}")
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-6
}

fn marker<'a>(song: &'a Song, at: f64) -> &'a TempoMarker {
    song.tempo_markers
        .iter()
        .find(|marker| (marker.start_seconds - at).abs() < 1e-6)
        .expect("marca")
}

#[test]
fn inserting_a_speed_marker_changes_nothing_you_hear() {
    // Canción sin warp: al crear el punto se activa, con ritmo 1.
    let mut song = song(120.0, vec![], vec![region("a", 0.0, 60.0, None)]);
    let id = insert_speed_marker(&mut song, 30.0, &ids).unwrap().unwrap();
    assert!(song.regions[0].warp_enabled);
    assert_eq!(song.regions[0].warp_source_bpm, Some(120.0));
    let marker = marker(&song, 30.0);
    assert_eq!(marker.id, id);
    assert_eq!(marker.bpm, 120.0);
    assert_eq!(marker.source_bpm, Some(120.0));
    assert!(close(warp_timeline_seconds_at(&song, 45.0), 45.0));
    assert!(!region_has_tempo_automation(&song, &song.regions[0]));
}

#[test]
fn outside_a_song_there_is_nothing_to_stretch() {
    let mut song = song(120.0, vec![], vec![region("a", 0.0, 60.0, None)]);
    assert_eq!(insert_speed_marker(&mut song, 70.0, &ids), Err(SpeedEditError::OutsideSong));
}

#[test]
fn lowering_a_point_slows_the_audio_from_there() {
    let mut song = song(120.0, vec![], vec![region("a", 0.0, 60.0, None)]);
    insert_speed_marker(&mut song, 30.0, &ids).unwrap();
    set_speed_bpm(&mut song, 30.0, 60.0, &ids).unwrap();
    assert!(close(warp_timeline_seconds_at(&song, 40.0), 50.0));
    assert!(close(source_seconds_at_view(&song, 50.0), 40.0));
    assert!(region_has_tempo_automation(&song, &song.regions[0]));
}

#[test]
fn a_recorded_tempo_change_stays_on_its_beat_when_the_speed_changes() {
    // La grabación pasa a 100 BPM en el segundo 40 (marca que la describe).
    // Al bajar la velocidad desde el 30 al 50 %, esa marca sigue diciendo
    // «100 grabados»: ahora suena a 50.
    let mut song = song(120.0, vec![tempo(40.0, 100.0)], vec![region("a", 0.0, 60.0, Some(120.0))]);
    insert_speed_marker(&mut song, 30.0, &ids).unwrap();
    set_speed_bpm(&mut song, 30.0, 60.0, &ids).unwrap();
    assert!(close(marker(&song, 40.0).bpm, 50.0));
    assert!(marker(&song, 40.0).source_bpm.is_none());
    let map = WarpMap::build(&song);
    let (_, recorded) = map.tempos_at_source(&song, 45.0);
    assert!(close(recorded, 100.0));
    assert!(close(map.ratio_at_view(map.view_at_source(45.0)), 0.5));
}

#[test]
fn the_start_of_the_song_is_a_point_too() {
    // Subir el arranque a 150 acelera hasta el primer punto de velocidad; el
    // punto del 30 conserva lo suyo.
    let mut song = song(120.0, vec![], vec![region("a", 0.0, 60.0, None)]);
    insert_speed_marker(&mut song, 30.0, &ids).unwrap();
    set_speed_bpm(&mut song, 0.0, 150.0, &ids).unwrap();
    assert_eq!(song.bpm, 150.0);
    let map = WarpMap::build(&song);
    assert!(close(map.ratio_at_view(1.0), 1.25));
    assert!(close(map.view_at_source(30.0), 24.0));
    assert!(close(map.ratio_at_view(30.0), 1.0));
}

#[test]
fn the_next_song_keeps_its_tempo() {
    let mut song = song(
        120.0,
        vec![],
        vec![region("a", 0.0, 60.0, None), region("b", 60.0, 120.0, None)],
    );
    insert_speed_marker(&mut song, 30.0, &ids).unwrap();
    set_speed_bpm(&mut song, 30.0, 90.0, &ids).unwrap();
    assert!(close(crate::warp::effective_bpm_at(&song, 70.0), 120.0));
    // Y empieza donde acaba la primera, ya estirada.
    assert!(close(warp_timeline_seconds_at(&song, 60.0), 30.0 + 30.0 * 120.0 / 90.0));
}

#[test]
fn clearing_a_point_gives_back_the_previous_speed() {
    let mut song = song(120.0, vec![tempo(40.0, 100.0)], vec![region("a", 0.0, 60.0, Some(120.0))]);
    let id = insert_speed_marker(&mut song, 30.0, &ids).unwrap().unwrap();
    set_speed_bpm(&mut song, 30.0, 60.0, &ids).unwrap();
    clear_speed_marker(&mut song, &id).unwrap();
    // Todo vuelve a sonar como se grabó: la marca del 30 dice 120 y la del 40, 100.
    assert!(close(marker(&song, 30.0).bpm, 120.0));
    assert!(close(marker(&song, 40.0).bpm, 100.0));
    assert!(close(warp_timeline_seconds_at(&song, 50.0), 50.0));
}

#[test]
fn deleting_a_point_gives_back_the_previous_speed() {
    let mut song = song(120.0, vec![tempo(40.0, 100.0)], vec![region("a", 0.0, 60.0, Some(120.0))]);
    let id = insert_speed_marker(&mut song, 30.0, &ids).unwrap().unwrap();
    set_speed_bpm(&mut song, 30.0, 60.0, &ids).unwrap();
    delete_speed_marker(&mut song, &id).unwrap();
    assert!(song.tempo_markers.iter().all(|marker| marker.id != id));
    assert!(close(marker(&song, 40.0).bpm, 100.0));
    assert!(close(warp_timeline_seconds_at(&song, 50.0), 50.0));
}

#[test]
fn moving_a_point_keeps_its_tempo_and_reads_the_recording_there() {
    // Grabada a 120 hasta el 40 y a 100 desde ahí. El punto que pone 60 BPM
    // en el 30 se mueve al 45: sigue sonando a 60, sobre 100 grabados.
    let mut song = song(120.0, vec![tempo(40.0, 100.0)], vec![region("a", 0.0, 60.0, Some(120.0))]);
    let id = insert_speed_marker(&mut song, 30.0, &ids).unwrap().unwrap();
    set_speed_bpm(&mut song, 30.0, 60.0, &ids).unwrap();
    move_speed_marker(&mut song, &id, 45.0).unwrap();
    let moved = marker(&song, 45.0);
    assert_eq!(moved.id, id);
    assert!(close(moved.bpm, 60.0));
    assert_eq!(moved.source_bpm, Some(100.0));
    // Antes del 45 todo suena como se grabó.
    assert!(close(marker(&song, 40.0).bpm, 100.0));
    assert!(close(warp_timeline_seconds_at(&song, 45.0), 45.0));
    let map = WarpMap::build(&song);
    assert!(close(map.ratio_at_view(map.view_at_source(50.0)), 0.6));
}

#[test]
fn a_tempo_out_of_range_is_refused() {
    let mut song = song(120.0, vec![], vec![region("a", 0.0, 60.0, None)]);
    insert_speed_marker(&mut song, 30.0, &ids).unwrap();
    assert_eq!(set_speed_bpm(&mut song, 30.0, 10.0, &ids), Err(SpeedEditError::BpmOutOfRange));
    assert_eq!(
        set_speed_bpm(&mut song, 20.0, 90.0, &ids),
        Err(SpeedEditError::MarkerNotFound),
        "sin punto en el 20 no hay nada que mover"
    );
}
