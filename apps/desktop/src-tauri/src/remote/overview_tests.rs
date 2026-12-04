use base64::{engine::general_purpose::STANDARD, Engine as _};
use libretracks_project::{WaveformLod, WaveformSummary};

use super::{overview_key, song_overview};
use crate::models::view::ClipSummary;

/// One peak per 0.1 s of source (4410 frames at 44.1 kHz), mono.
fn summary(peaks: Vec<f32>) -> WaveformSummary {
    WaveformSummary {
        version: 6,
        duration_seconds: peaks.len() as f64 * 0.1,
        sample_rate: 44_100,
        lods: vec![WaveformLod {
            resolution_frames: 4_410,
            min_peaks: peaks.iter().map(|peak| -peak).collect(),
            max_peaks: peaks,
            min_peaks_right: Vec::new(),
            max_peaks_right: Vec::new(),
        }],
        seek_index: Vec::new(),
        source_size: 0,
        source_modified_millis: 0,
    }
}

fn clip(key: &str, start: f64, duration: f64) -> ClipSummary {
    ClipSummary {
        id: format!("clip-{key}"),
        track_id: "t".into(),
        track_name: "Track".into(),
        file_path: format!("audio/{key}.wav"),
        waveform_key: key.into(),
        is_missing: false,
        timeline_start_seconds: start,
        source_start_seconds: 0.0,
        source_window_duration_seconds: duration,
        source_duration_seconds: duration,
        duration_seconds: duration,
        gain: 1.0,
        color: None,
        fade_in_seconds: None,
        fade_out_seconds: None,
        fade_in_curve: None,
        fade_out_curve: None,
        channel_mode: libretracks_core::ChannelMode::Stereo,
        warp_pieces: None,
    }
}

fn levels(base64: &str) -> Vec<u16> {
    STANDARD
        .decode(base64)
        .unwrap()
        .chunks(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect()
}

#[test]
fn quiet_then_loud_keeps_its_shape_and_the_loudest_bucket_is_full_scale() {
    // 1 s quiet (0.2) then 1 s loud (0.8), placed 1 s into the timeline.
    let mut peaks = vec![0.2; 10];
    peaks.extend(vec![0.8; 10]);
    let found = summary(peaks);
    let clips = [clip("a", 1.0, 2.0)];
    let overview = song_overview(3.0, &clips, |key| (key == "a").then_some(&found));

    assert_eq!(overview.bucket_seconds, 0.1);
    let values = levels(&overview.levels_base64);
    assert_eq!(values.len(), 30);
    // Nothing before the clip starts.
    assert!(values[..10].iter().all(|value| *value == 0));
    // Quiet part a quarter of the loud part, which is full scale.
    assert!((values[15] as f64 - 65535.0 * 0.25).abs() < 2.0);
    assert_eq!(values[25], 65535);
}

#[test]
fn clips_add_up_and_a_missing_waveform_counts_as_silence() {
    let found = summary(vec![0.5; 10]);
    let clips = [clip("a", 0.0, 1.0), clip("a", 0.0, 1.0), clip("not-yet", 1.0, 1.0)];
    let overview = song_overview(2.0, &clips, |key| (key == "a").then_some(&found));
    let values = levels(&overview.levels_base64);
    assert_eq!(values[5], 65535);
    assert!(values[15..].iter().all(|value| *value == 0));
}

#[test]
fn the_key_moves_when_a_waveform_arrives_but_not_otherwise() {
    let found = summary(vec![0.5; 10]);
    let clips = [clip("a", 0.0, 1.0)];
    let before = overview_key(1.0, &clips, |_| None);
    let after = overview_key(1.0, &clips, |key| (key == "a").then_some(&found));
    assert_ne!(before, after);
    assert_eq!(after, overview_key(1.0, &clips, |key| (key == "a").then_some(&found)));
    let moved = [clip("a", 0.5, 1.0)];
    assert_ne!(after, overview_key(1.0, &moved, |key| (key == "a").then_some(&found)));
}

#[test]
fn an_empty_timeline_still_sends_one_silent_bucket() {
    let overview = song_overview(0.0, &[], |_| None);
    assert_eq!(levels(&overview.levels_base64), vec![0]);
}
