//! The song's overview waveform for the remote's Performance tab.
//!
//! The remote never receives the waveform summaries (tens of MB for a
//! multitrack), so the computer folds them into one small level per tenth of
//! a second over the whole timeline, the same shape the computer's
//! Performance view draws (setlist/songOverviewPeaks.ts): for each bucket,
//! every clip adds its MEAN level there, not its peak. The remote scales each
//! song by its own loudest bucket.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use libretracks_project::{WaveformLod, WaveformSummary};
use serde::Serialize;

use crate::models::view::ClipSummary;

/// A tenth of a second per level: a whole song across a phone is a few
/// hundred pixels, and zoomed in to a section still reads well.
const BUCKET_SECONDS: f64 = 0.1;
/// An 80-minute setlist is 48 000 buckets (~128 KB once); never more than this.
const MAX_BUCKETS: usize = 65_536;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSongOverview {
    pub duration_seconds: f64,
    pub bucket_seconds: f64,
    /// One little-endian u16 per bucket, scaled so the timeline's loudest
    /// bucket is 65535.
    pub levels_base64: String,
}

/// Changes when the clips' placement or their waveforms change (a summary
/// arriving or growing while it is analysed), not on mix changes.
pub fn overview_key<'a>(
    duration_seconds: f64,
    clips: &[ClipSummary],
    summary: impl Fn(&str) -> Option<&'a WaveformSummary>,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    duration_seconds.to_bits().hash(&mut hasher);
    for clip in clips {
        clip.waveform_key.hash(&mut hasher);
        clip.timeline_start_seconds.to_bits().hash(&mut hasher);
        clip.duration_seconds.to_bits().hash(&mut hasher);
        clip.source_start_seconds.to_bits().hash(&mut hasher);
        clip.source_window_duration_seconds.to_bits().hash(&mut hasher);
        match summary(&clip.waveform_key) {
            Some(found) => {
                found.lods.len().hash(&mut hasher);
                found
                    .primary_lod()
                    .map(|lod| lod.max_peaks.len())
                    .hash(&mut hasher);
                found.duration_seconds.to_bits().hash(&mut hasher);
            }
            None => 0usize.hash(&mut hasher),
        }
    }
    hasher.finish()
}

/// The overview of the whole timeline. A clip whose waveform is not ready
/// adds nothing until it is.
pub fn song_overview<'a>(
    duration_seconds: f64,
    clips: &[ClipSummary],
    summary: impl Fn(&str) -> Option<&'a WaveformSummary>,
) -> RemoteSongOverview {
    let duration = duration_seconds.max(0.0);
    let count = ((duration / BUCKET_SECONDS).ceil() as usize).clamp(1, MAX_BUCKETS);
    let bucket_seconds = if duration > 0.0 {
        duration / count as f64
    } else {
        BUCKET_SECONDS
    };
    let levels = overview_levels(clips, &summary, count, bucket_seconds);
    let loudest = levels.iter().copied().fold(0.0_f32, f32::max);
    let mut bytes = Vec::with_capacity(count * 2);
    for level in levels {
        let scaled = if loudest > 0.0 {
            ((level / loudest).clamp(0.0, 1.0) * 65535.0).round() as u16
        } else {
            0
        };
        bytes.extend_from_slice(&scaled.to_le_bytes());
    }
    RemoteSongOverview {
        duration_seconds: duration,
        bucket_seconds,
        levels_base64: STANDARD.encode(bytes),
    }
}

fn overview_levels<'a>(
    clips: &[ClipSummary],
    summary: &impl Fn(&str) -> Option<&'a WaveformSummary>,
    count: usize,
    bucket_seconds: f64,
) -> Vec<f32> {
    let mut out = vec![0.0_f32; count];
    let end = count as f64 * bucket_seconds;
    for clip in clips {
        let clip_start = clip.timeline_start_seconds;
        let clip_end = clip_start + clip.duration_seconds;
        if clip.duration_seconds <= 0.0 || clip_end <= 0.0 || clip_start >= end {
            continue;
        }
        let Some(found) = summary(&clip.waveform_key) else {
            continue;
        };
        let Some(lod) = select_lod(found, 1.0 / bucket_seconds) else {
            continue;
        };
        if found.sample_rate == 0 || lod.resolution_frames == 0 {
            continue;
        }
        let peaks_per_source_second = found.sample_rate as f64 / lod.resolution_frames as f64;
        let lod_buckets = lod.max_peaks.len().min(lod.min_peaks.len());
        if lod_buckets == 0 {
            continue;
        }
        // Warp stretches the source window over the clip's timeline duration.
        let source_per_timeline = if clip.source_window_duration_seconds > 0.0 {
            clip.source_window_duration_seconds / clip.duration_seconds
        } else {
            1.0
        };
        let first = (clip_start / bucket_seconds).floor().max(0.0) as usize;
        let last = (((clip_end / bucket_seconds).ceil() as usize).saturating_sub(1)).min(count - 1);
        for bucket in first..=last {
            let t0 = clip_start.max(bucket as f64 * bucket_seconds);
            let t1 = clip_end.min((bucket + 1) as f64 * bucket_seconds);
            if t1 <= t0 {
                continue;
            }
            let s0 = clip.source_start_seconds + (t0 - clip_start) * source_per_timeline;
            let s1 = clip.source_start_seconds + (t1 - clip_start) * source_per_timeline;
            let i0 = ((s0 * peaks_per_source_second).floor().max(0.0) as usize).min(lod_buckets);
            let i1 = ((s1 * peaks_per_source_second).ceil() as usize)
                .max(i0 + 1)
                .min(lod_buckets);
            if i1 <= i0 {
                continue;
            }
            let mut total = 0.0_f32;
            for index in i0..i1 {
                total += peak_at(lod, index);
            }
            out[bucket] += (total / (i1 - i0) as f32) * ((t1 - t0) / bucket_seconds) as f32;
        }
    }
    out
}

fn peak_at(lod: &WaveformLod, index: usize) -> f32 {
    let value = |peaks: &[f32]| peaks.get(index).map(|peak| peak.abs()).unwrap_or(0.0);
    value(&lod.min_peaks)
        .max(value(&lod.max_peaks))
        .max(value(&lod.min_peaks_right))
        .max(value(&lod.max_peaks_right))
}

/// The coarsest level that still has at least `per_second` peaks per source
/// second; the finest there is otherwise.
fn select_lod(summary: &WaveformSummary, per_second: f64) -> Option<&WaveformLod> {
    let rate = |lod: &WaveformLod| summary.sample_rate as f64 / lod.resolution_frames.max(1) as f64;
    summary
        .lods
        .iter()
        .filter(|lod| rate(lod) >= per_second)
        .min_by(|a, b| rate(a).total_cmp(&rate(b)))
        .or_else(|| summary.lods.iter().max_by(|a, b| rate(a).total_cmp(&rate(b))))
}

#[cfg(test)]
#[path = "overview_tests.rs"]
mod tests;
