//! Recortar una canción desde el borde de su barra: corta los clips, quita lo
//! de fuera y cierra el hueco. Fixture de `song_structure_tests` (120 BPM, un
//! compás = 2 s): r2 de 8 a 40 con secciones a/b/c en 8/16/32 y clips
//! xa/xb/xc; r3 de 40 a 48 con c3 en 41 y m3 en 40.

use crate::audio::engine::AudioController;
use crate::state::song_structure::tests::{base_song, close, session_with, song_of};

use super::trim_song;

fn region(song: &libretracks_core::Song, id: &str) -> (f64, f64) {
    let region = song.regions.iter().find(|r| r.id == id).expect("región");
    (region.start_seconds, region.end_seconds)
}

fn clip(song: &libretracks_core::Song, id: &str) -> (f64, f64, f64) {
    let clip = song.clips.iter().find(|c| c.id == id).expect("clip");
    (clip.timeline_start_seconds, clip.source_start_seconds, clip.duration_seconds)
}

fn section(song: &libretracks_core::Song, id: &str) -> f64 {
    song.section_markers.iter().find(|m| m.id == id).expect("sección").start_seconds
}

#[test]
fn trimming_the_start_cuts_the_silence_and_closes_the_gap() {
    let mut song = base_song();
    assert!(trim_song(&mut song, "r2", 12.0, 40.0).unwrap());

    let (start, end) = region(&song, "r2");
    close(start, 8.0, "la canción empieza donde empezaba");
    close(end, 36.0, "y dura 4 s menos");
    let (at, source, duration) = clip(&song, "xa");
    close(at, 8.0, "el clip cortado arranca con la canción");
    close(source, 4.0, "sin los 4 s de silencio");
    close(duration, 4.0, "y dura lo que quedaba");
    close(clip(&song, "xb").0, 12.0, "el resto se acerca lo mismo");
    close(section(&song, "a"), 8.0, "la sección que regía sigue en el inicio");
    close(section(&song, "b"), 12.0, "las demás, donde suenan");
    let t2 = song.tempo_markers.iter().find(|m| m.id == "t2").unwrap();
    close(t2.start_seconds, 8.0, "el tempo sigue en el inicio");
    close(region(&song, "r3").0, 36.0, "la siguiente canción, pegada como antes");
    close(clip(&song, "c3").0, 37.0, "con su audio");
}

#[test]
fn trimming_the_end_cuts_the_tail_and_brings_the_next_song_to_a_downbeat() {
    let mut song = base_song();
    assert!(trim_song(&mut song, "r2", 8.0, 35.0).unwrap());

    close(region(&song, "r2").1, 35.0, "la canción acaba donde se soltó");
    let (at, source, duration) = clip(&song, "xc");
    close(at, 32.0, "el último clip no se mueve");
    close(source, 0.0, "ni su audio");
    close(duration, 3.0, "solo se corta");
    close(region(&song, "r3").0, 36.0, "la siguiente, en el primer compás tras el final");
    close(section(&song, "m3"), 36.0, "con su marca");
    close(clip(&song, "c3").0, 37.0, "y su audio");
}

#[test]
fn a_trim_that_cuts_nothing_changes_nothing() {
    let mut song = base_song();
    let before = song.clone();
    assert!(!trim_song(&mut song, "r2", 8.0, 40.0).unwrap());
    assert_eq!(song, before);
}

#[test]
fn the_session_trims_and_undoes_in_one_step() {
    let mut session = session_with(base_song(), vec![]);
    let audio = AudioController::default();
    session.trim_song_region("r2", 12.0, 40.0, &audio).expect("recorte");
    close(region(&song_of(&session), "r2").1, 36.0, "recortada");
    session.undo_action(&audio).expect("deshacer");
    close(region(&song_of(&session), "r2").1, 40.0, "como estaba");
    close(clip(&song_of(&session), "xa").1, 0.0, "con todo su audio");
}
