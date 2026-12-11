//! Recortar un clip arrastrando su borde no lo mueve de sitio, ni siquiera en
//! una canción con la velocidad cambiada: la ventana llega en segundos de
//! vista y el clip se guarda en los de la grabación.

use libretracks_core::{source_seconds_at_view, warp_timeline_seconds_at};

use super::clip_window_from_view;
use crate::state::song_structure::tests::{base_song, close};

/// r2 (8 → 40) con warp: grabada a 120 y sonando a 150.
fn faster_song() -> libretracks_core::Song {
    let mut song = base_song();
    let region = song.regions.iter_mut().find(|r| r.id == "r2").unwrap();
    region.warp_enabled = true;
    region.warp_source_bpm = Some(120.0);
    song.tempo_markers.iter_mut().find(|m| m.id == "t2").unwrap().bpm = 150.0;
    song
}

#[test]
fn trimming_the_start_keeps_the_audio_where_it_sounds() {
    let song = faster_song();
    // Clip de 10 a 30 (grabación), con el audio desde el segundo 2 del archivo.
    let view_start = warp_timeline_seconds_at(&song, 10.0);
    let view_end = warp_timeline_seconds_at(&song, 30.0);
    let new_view_start = view_start + 3.0;

    let (start, source_start, duration) =
        clip_window_from_view(&song, 10.0, 2.0, 20.0, new_view_start, 2.0 + 3.0, view_end - new_view_start);

    let expected = source_seconds_at_view(&song, new_view_start);
    close(start, expected, "el borde cae donde se soltó");
    close(source_start, 2.0 + (expected - 10.0), "el audio avanza lo mismo que el borde");
    close(start + duration, 30.0, "el final no se mueve");
    // Lo que sonaba en el nuevo inicio sigue sonando ahí.
    close(warp_timeline_seconds_at(&song, start), new_view_start, "mismo sitio en la vista");
}

#[test]
fn trimming_the_end_keeps_the_start() {
    let song = faster_song();
    let view_start = warp_timeline_seconds_at(&song, 10.0);
    let new_view_end = warp_timeline_seconds_at(&song, 30.0) - 4.0;

    let (start, source_start, duration) =
        clip_window_from_view(&song, 10.0, 2.0, 20.0, view_start, 2.0, new_view_end - view_start);

    close(start, 10.0, "el inicio no se mueve");
    close(source_start, 2.0, "ni el audio");
    close(start + duration, source_seconds_at_view(&song, new_view_end), "el final, donde se soltó");
}
