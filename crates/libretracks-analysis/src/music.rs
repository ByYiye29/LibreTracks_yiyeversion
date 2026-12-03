//! Tempo estimated from the music, for songs whose multitrack has no click.
//!
//! 1. An onset envelope: how much the log spectrum rises from one frame to the
//!    next (spectral flux), every ~12 ms.
//! 2. The tempo: the envelope's autocorrelation, combed over the beat's
//!    multiples and weighted towards common tempos, picks the beat period.
//! 3. The beats: dynamic programming (Ellis 2007) lays a beat on the strong
//!    onsets while keeping the spacing close to that period.
//! 4. The bar: the beat phase where the low end (kick, bass) hits hardest is
//!    taken as beat 1. A guess, and reported as one.
//!
//! The result is ONE tempo for the whole song, fitted through every beat. A
//! multitrack without its click was still almost always recorded to one, so
//! its tempo is constant; fitting segment by segment as with a click cut real
//! songs into dozens of pieces on the band's natural looseness. When the beats
//! stray far from that one tempo, the song is flagged as variable.

use crate::click::{ClickAnalysis, ClickWarning, ClickWarningKind, TempoSegment};
use crate::dsp::decimate;
use crate::fft::fft;

const FRAME: usize = 1024;
const HOP: usize = 128;
/// Spectral flux range: below, rumble; above, cymbal hiss that blurs beats.
const FLUX_MIN_HZ: f64 = 30.0;
const FLUX_MAX_HZ: f64 = 5000.0;
/// The low end used to find beat 1 (kick and bass).
const LOW_MAX_HZ: f64 = 200.0;
/// Tempo search range.
const MIN_BPM: f64 = 50.0;
const MAX_BPM: f64 = 200.0;
/// Tempo preference: a log-normal around this BPM, one octave wide. Breaks
/// the tie between a tempo and its half or double. Chosen with
/// `TempoScoring` by a sweep over 11 real songs with click (see the plan):
/// worship ballads (63-79) are common, so the centre sits low.
const PRIOR_CENTER_BPM: f64 = 90.0;
const PRIOR_OCTAVES: f64 = 1.0;
/// How strongly the beat tracker sticks to the period (librosa's default).
const TIGHTNESS: f64 = 100.0;
/// Below this tempogram peak contrast the tempo is reported as doubtful.
const CONFIDENT_CONTRAST: f64 = 2.5;

/// How the tempogram is scored: the autocorrelation at the beat period, plus
/// some of it at twice and four times the period (a real beat lines up with
/// its bar), times a log-normal preference around `center_bpm`.
#[derive(Debug, Clone, Copy)]
pub struct TempoScoring {
    pub double_weight: f64,
    pub quadruple_weight: f64,
    pub center_bpm: f64,
    pub octaves: f64,
}

/// The sweep's best (9 of 11 right). Among the settings that tie, this one
/// misses by an octave (fixable with ×2 in the review) rather than by 4:3.
const TEMPO_SCORING: TempoScoring = TempoScoring {
    double_weight: 0.25,
    quadruple_weight: 0.0,
    center_bpm: PRIOR_CENTER_BPM,
    octaves: PRIOR_OCTAVES,
};
/// Below this tempo the reading is checked for being half the real one.
const HALF_TEMPO_CHECK_BELOW_BPM: f64 = 100.0;
/// Fewer beats than this is not music with a pulse.
const MIN_BEATS: usize = 8;
/// Beats straying further than this (RMS) from the one fitted tempo: the
/// song speeds up or slows down, and one tempo does not describe it.
const VARIABLE_TEMPO_RMS_SECONDS: f64 = 0.06;
/// A rounded BPM is kept when it is this close to the fitted one (a
/// four-minute song pins its tempo to a few hundredths).
const ROUNDING_TOLERANCE_BPM: f64 = 0.08;
/// Where a beat really is, from the frame whose flux peaks. Measured against
/// the click on 9 real songs: the flux peaks a median 24 ms before the beat
/// sounds (the log spectrum jumps as soon as the attack enters the window).
const BEAT_DELAY_SECONDS: f64 = 0.024;
/// Beats further than this from the fitted grid (a beat laid on an off-beat
/// in a sparse passage) do not count for the fit.
const MIN_OUTLIER_SECONDS: f64 = 0.02;

/// Estimate the tempo map of a mono mix of the song's tracks (drums, bass,
/// everything but the cues). `fallback_beats_per_bar` is the meter assumed.
pub fn analyze_music_tempo(
    samples: &[f32],
    sample_rate: u32,
    fallback_beats_per_bar: u32,
) -> ClickAnalysis {
    let (signal, rate) = decimate(samples, f64::from(sample_rate.max(1)));
    let envelope = onset_envelope(&signal, rate);
    let fps = rate / HOP as f64;
    let mut warnings = vec![ClickWarning {
        seconds: 0.0,
        kind: ClickWarningKind::EstimatedWithoutClick,
    }];
    let no_pulse = |mut warnings: Vec<ClickWarning>| {
        warnings.push(ClickWarning {
            seconds: 0.0,
            kind: ClickWarningKind::NoClick,
        });
        ClickAnalysis {
            segments: Vec::new(),
            warnings,
            beat_count: 0,
            downbeat_known: false,
        }
    };
    let Some((period, contrast)) = estimate_period(&envelope.flux, fps, TEMPO_SCORING) else {
        return no_pulse(warnings);
    };
    if contrast < CONFIDENT_CONTRAST {
        warnings.push(ClickWarning {
            seconds: 0.0,
            kind: ClickWarningKind::UncertainTempo,
        });
    }
    let mut period = period;
    let mut beat_frames = track_beats(&envelope.flux, period);
    // The tempo preference leans slow (ballads are common), so a fast song
    // can come out at half its tempo: then the half-way points between the
    // "beats" (the real beats 2 and 4) hit as hard as the beats, with more
    // low end. Measured on stems from 54 to 176 BPM.
    if 60.0 * fps / period < HALF_TEMPO_CHECK_BELOW_BPM && beat_frames.len() >= MIN_BEATS {
        let (flux_ratio, low_ratio) = offbeat_ratios(&envelope, &beat_frames);
        let half = (flux_ratio > 0.5 && low_ratio > 1.25) || (flux_ratio > 0.7 && low_ratio > 1.0);
        if half {
            let doubled = track_beats(&envelope.flux, period / 2.0);
            if doubled.len() >= MIN_BEATS {
                period /= 2.0;
                beat_frames = doubled;
            }
        }
    }
    if beat_frames.len() < MIN_BEATS {
        return no_pulse(warnings);
    }

    let beats_per_bar = fallback_beats_per_bar.max(1) as usize;
    let seconds_of = |frames: &[usize]| -> Vec<f64> {
        frames
            .iter()
            .map(|&frame| (frame * HOP + FRAME / 2) as f64 / rate + BEAT_DELAY_SECONDS)
            .collect()
    };
    let mut times = seconds_of(&beat_frames);
    let mut fit = fit_grid(&times, period * HOP as f64 / rate);
    // The tracker holds the beats to the tempogram's period, which is only
    // as fine as its lag grid: track again with the fitted period, so a song
    // at 100 does not come out at 99.7.
    let retracked = track_beats(&envelope.flux, fit.period * rate / HOP as f64);
    if retracked.len() >= MIN_BEATS {
        let retimed = seconds_of(&retracked);
        let refit = fit_grid(&retimed, fit.period);
        if refit.inliers * 10 >= fit.inliers * 9 {
            fit = refit;
            times = retimed;
            beat_frames = retracked;
        }
    }
    // A song that changes tempo (stems split from a record made without a
    // click, a band that pushes the chorus or slows down at the end): the
    // tempo is followed bar by bar, as a live click would, with a segment
    // wherever the beats leave the tempo before.
    let variable = fit.rms > VARIABLE_TEMPO_RMS_SECONDS || fit.inliers * 5 < times.len() * 3;
    let steps = tempo_change_segments(&envelope, rate, fit.period, beats_per_bar);
    // Followed always: besides the tempo, it reads the meter changes (a 3/4
    // bridge, a 2/4 bar thrown in) that one steady tempo would hide.
    let followed = follow_tempo(&envelope, rate, fit.period, beats_per_bar);
    let meter_changes = followed.as_ref().is_some_and(|segments| {
        segments.iter().any(|segment| segment.beats_per_bar as usize != beats_per_bar.max(1))
    });
    // Followed into several tempos (drift, a push, a slowdown): that map
    // keeps the click on the band better than any one tempo.
    let several = followed.as_ref().is_some_and(|segments| segments.len() > 1);
    if variable || steps.is_some() || meter_changes || several {
        if let Some(segments) = followed {
            return ClickAnalysis {
                segments,
                warnings,
                beat_count: times.len(),
                downbeat_known: false,
            };
        }
    }
    if let Some(segments) = steps {
        return ClickAnalysis {
            segments,
            warnings,
            beat_count: times.len(),
            downbeat_known: false,
        };
    }
    let phase = downbeat_phase(&envelope.low, &beat_frames, beats_per_bar);
    let (intercept, beat_seconds) = (fit.intercept, fit.period);
    // Most beats far from one tempo: the band speeds up or slows down.
    if fit.rms > VARIABLE_TEMPO_RMS_SECONDS || fit.inliers * 5 < times.len() * 3 {
        warnings.push(ClickWarning {
            seconds: 0.0,
            kind: ClickWarningKind::VariableTempo,
        });
    }
    let bpm = round_bpm(60.0 / beat_seconds);
    // Re-anchor on the rounded tempo: the grid that best fits the beats.
    let rounded_beat = 60.0 / bpm;
    let grid_index = |t: f64| ((t - intercept) / beat_seconds).round();
    // Anchored on the beats that fit (the median resists the stray ones).
    let mut offsets: Vec<f64> = times
        .iter()
        .map(|&t| t - grid_index(t) * rounded_beat)
        .collect();
    offsets.sort_by(f64::total_cmp);
    let anchor = offsets[offsets.len() / 2];
    let first_downbeat_index = grid_index(times[phase.min(times.len() - 1)]);
    let start_seconds = anchor + first_downbeat_index * rounded_beat;
    let last_index = grid_index(*times.last().unwrap_or(&start_seconds));
    let bars = (((last_index - first_downbeat_index) / beats_per_bar as f64).floor() as u32) + 1;
    ClickAnalysis {
        segments: vec![TempoSegment {
            start_seconds,
            bpm,
            beats_per_bar: beats_per_bar as u32,
            beat_unit: 4,
            bars,
            end_bpm: None,
        }],
        warnings,
        beat_count: times.len(),
        downbeat_known: false,
    }
}

/// Window over which the local tempo is measured, and its step.
const LOCAL_WINDOW_SECONDS: f64 = 8.0;
const LOCAL_HOP_SECONDS: f64 = 2.0;
/// The local tempo is searched this far (as a ratio) around the song's, so a
/// window never reads the half or double tempo.
const LOCAL_RANGE: f64 = 1.3;
/// A tempo change: the local tempo away from the segment's by this much
/// (BPM, and as a fraction) ...
const CHANGE_MIN_BPM: f64 = 2.0;
const CHANGE_MIN_FRACTION: f64 = 0.03;
/// ... for this many windows in a row (with the hop, ~8 s), so a fill or a
/// break does not cut the song.
const CHANGE_MIN_WINDOWS: usize = 4;

fn frame_seconds(frame: usize, rate: f64) -> f64 {
    (frame * HOP + FRAME / 2) as f64 / rate + BEAT_DELAY_SECONDS
}

fn median(values: &[f64]) -> f64 {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    sorted[sorted.len() / 2]
}

/// The beat period (frames) of `flux[from..to]`, searched around `around`.
fn local_period(flux: &[f64], from: usize, to: usize, around: f64) -> Option<f64> {
    let lo = (around / LOCAL_RANGE).floor().max(2.0) as usize;
    let hi = (around * LOCAL_RANGE).ceil() as usize;
    if to <= from + hi * 2 {
        return None;
    }
    let ac = |lag: usize| -> f64 {
        let end = to.saturating_sub(lag);
        if end <= from {
            return 0.0;
        }
        (from..end).map(|i| flux[i] * flux[i + lag]).sum::<f64>() / (end - from) as f64
    };
    let scores: Vec<f64> = (lo..=hi)
        .map(|lag| ac(lag) + 0.25 * ac(2 * lag))
        .collect();
    let (best_index, &best) = scores
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.total_cmp(b.1))?;
    if best <= 0.0 {
        return None;
    }
    let mut period = (lo + best_index) as f64;
    if best_index > 0 && best_index + 1 < scores.len() {
        let (left, right) = (scores[best_index - 1], scores[best_index + 1]);
        let denominator = left - 2.0 * best + right;
        if denominator.abs() > 1e-12 {
            period += (0.5 * (left - right) / denominator).clamp(-0.5, 0.5);
        }
    }
    Some(period)
}

/// Where the tempo changes, as window-index ranges of steady tempo. None when
/// the song holds one tempo.
fn steady_runs(bpms: &[f64]) -> Option<Vec<(usize, usize)>> {
    let threshold = |reference: f64| CHANGE_MIN_BPM.max(CHANGE_MIN_FRACTION * reference);
    let mut runs: Vec<(usize, usize)> = Vec::new();
    let mut start = 0;
    let mut away = 0;
    for i in 0..bpms.len() {
        let reference = median(&bpms[start..=i.saturating_sub(away).max(start)]);
        if (bpms[i] - reference).abs() > threshold(reference) {
            away += 1;
            if away >= CHANGE_MIN_WINDOWS && i + 1 - away > start {
                let cut = i + 1 - away;
                runs.push((start, cut));
                start = cut;
                away = 0;
            }
        } else {
            away = 0;
        }
    }
    runs.push((start, bpms.len()));
    // Too short to stand alone: joined to the one before.
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for run in runs {
        match merged.last_mut() {
            Some(last) if run.1 - run.0 < CHANGE_MIN_WINDOWS => last.1 = run.1,
            Some(last) => {
                let (a, b) = (median(&bpms[last.0..last.1]), median(&bpms[run.0..run.1]));
                if (a - b).abs() <= threshold(a) {
                    last.1 = run.1;
                } else {
                    merged.push(run);
                }
            }
            None => merged.push(run),
        }
    }
    (merged.len() > 1).then_some(merged)
}

/// One segment per tempo, when the music changes tempo; None when it holds
/// one (or the changes cannot be read well enough).
fn tempo_change_segments(
    envelope: &Envelope,
    rate: f64,
    song_period_seconds: f64,
    beats_per_bar: usize,
) -> Option<Vec<TempoSegment>> {
    let flux = &envelope.flux;
    let fps = rate / HOP as f64;
    let window = (LOCAL_WINDOW_SECONDS * fps).round() as usize;
    let hop = (LOCAL_HOP_SECONDS * fps).round().max(1.0) as usize;
    if flux.len() < window * 3 {
        return None;
    }
    let around = song_period_seconds * fps;
    let mut centers = Vec::new();
    let mut periods = Vec::new();
    let mut from = 0;
    while from + window <= flux.len() {
        if let Some(period) = local_period(flux, from, from + window, around) {
            centers.push(from + window / 2);
            periods.push(period);
        }
        from += hop;
    }
    if periods.len() < CHANGE_MIN_WINDOWS * 2 {
        return None;
    }
    let raw: Vec<f64> = periods.iter().map(|p| 60.0 * fps / p).collect();
    // Median of five: one odd window does not count as a change.
    let bpms: Vec<f64> = (0..raw.len())
        .map(|i| median(&raw[i.saturating_sub(2)..(i + 3).min(raw.len())]))
        .collect();
    let runs = steady_runs(&bpms)?;

    // Beats and grid of `flux[from..to]` at about `period_frames`.
    let read = |from: usize, to: usize, period_frames: f64| -> Option<(Vec<usize>, Vec<f64>, GridFit)> {
        if to <= from {
            return None;
        }
        let beats: Vec<usize> = track_beats(&flux[from..to], period_frames)
            .into_iter()
            .map(|frame| frame + from)
            .collect();
        if beats.len() < MIN_BEATS {
            return None;
        }
        let times: Vec<f64> = beats.iter().map(|&frame| frame_seconds(frame, rate)).collect();
        let fit = fit_grid(&times, period_frames * HOP as f64 / rate);
        (fit.period > 0.0).then_some((beats, times, fit))
    };
    let periods: Vec<f64> = runs
        .iter()
        .map(|&(first, last)| 60.0 * fps / median(&bpms[first..last]))
        .collect();
    // First guess of where each change is, from the windows.
    let mut bounds: Vec<usize> = vec![0];
    for run in &runs[1..] {
        bounds.push(centers[run.0].saturating_sub(window / 4));
    }
    bounds.push(flux.len());
    // Then refined on the hits: the instant that best splits the onsets
    // between the grid before and the grid after.
    for k in 1..runs.len() {
        let (_, _, before) = read(bounds[k - 1], bounds[k], periods[k - 1])?;
        let (_, _, after) = read(bounds[k], bounds[k + 1], periods[k])?;
        let zone_from = bounds[k].saturating_sub(window).max(bounds[k - 1]);
        let zone_to = (bounds[k] + window).min(bounds[k + 1]);
        let onsets: Vec<f64> = (zone_from.max(1)..zone_to.saturating_sub(1))
            .filter(|&i| flux[i] > 0.5 && flux[i] >= flux[i - 1] && flux[i] > flux[i + 1])
            .map(|i| frame_seconds(i, rate))
            .collect();
        if onsets.is_empty() {
            continue;
        }
        let off = |t: f64, fit: &GridFit| {
            let k = ((t - fit.intercept) / fit.period).round();
            (t - (fit.intercept + k * fit.period)).abs().min(0.05)
        };
        let before_cost: Vec<f64> = onsets.iter().map(|&t| off(t, &before)).collect();
        let after_cost: Vec<f64> = onsets.iter().map(|&t| off(t, &after)).collect();
        let mut best = (f64::INFINITY, 0);
        for split in 0..=onsets.len() {
            let cost = before_cost[..split].iter().sum::<f64>() + after_cost[split..].iter().sum::<f64>();
            if cost < best.0 {
                best = (cost, split);
            }
        }
        let split_seconds = match best.1 {
            0 => onsets[0] - 0.01,
            n if n == onsets.len() => onsets[n - 1] + 0.01,
            n => (onsets[n - 1] + onsets[n]) / 2.0,
        };
        bounds[k] = (((split_seconds - BEAT_DELAY_SECONDS) * rate - (FRAME / 2) as f64) / HOP as f64)
            .round()
            .clamp(bounds[k - 1] as f64 + 1.0, bounds[k + 1] as f64 - 1.0) as usize;
    }

    let mut segments: Vec<TempoSegment> = Vec::new();
    for (index, period_frames) in periods.iter().enumerate() {
        let (beats, times, fit) = read(bounds[index], bounds[index + 1], *period_frames)?;
        let bpm = round_bpm(60.0 / fit.period);
        let beat = 60.0 / bpm;
        let on_grid = |t: f64| fit.intercept + ((t - fit.intercept) / fit.period).round() * fit.period;
        let start_seconds = match segments.last_mut() {
            None => {
                let phase = downbeat_phase(&envelope.low, &beats, beats_per_bar);
                on_grid(times[phase.min(times.len() - 1)])
            }
            Some(previous) => {
                // The previous tempo runs whole bars up to the change; this
                // one picks up on its own beat nearest to that bar line.
                let change = frame_seconds(bounds[index], rate);
                let bar = previous.bar_seconds();
                let bars = ((change - previous.start_seconds) / bar).round().max(1.0);
                previous.bars = bars as u32;
                on_grid(previous.start_seconds + bars * bar)
            }
        };
        let last_time = *times.last().unwrap_or(&start_seconds);
        let bar = beat * beats_per_bar as f64;
        let bars = (((last_time - start_seconds) / bar).floor().max(0.0) as u32) + 1;
        segments.push(TempoSegment {
            start_seconds,
            bpm,
            beats_per_bar: beats_per_bar as u32,
            beat_unit: 4,
            bars,
            end_bpm: None,
        });
    }
    // Two neighbours that came out at the same tempo after all: one segment.
    let mut joined: Vec<TempoSegment> = Vec::new();
    for segment in segments {
        match joined.last_mut() {
            Some(last) if (last.bpm - segment.bpm).abs() < CHANGE_MIN_BPM => {
                let bar = last.bar_seconds();
                let end = segment.start_seconds + segment.duration_seconds();
                last.bars = ((end - last.start_seconds) / bar).round().max(1.0) as u32;
            }
            _ => joined.push(segment),
        }
    }
    (joined.len() > 1).then_some(joined)
}

/// Window for the local tempo the drifting tracker follows, and its step:
/// shorter than for the step changes, so a ritardando is seen as it happens.
const FOLLOW_WINDOW_SECONDS: f64 = 6.0;
const FOLLOW_HOP_SECONDS: f64 = 1.0;
/// A stretch of bars keeps one tempo while every beat in it stays this close
/// to that tempo's grid: about the looseness of a band playing to a click.
const FOLLOW_MAX_ERROR_SECONDS: f64 = 0.030;
/// Beats are moved to the onset peak within this many frames of where the
/// tracker laid them.
const PEAK_SEARCH_FRAMES: usize = 3;
/// Neighbouring stretches closer than this (BPM) are one tempo.
const FOLLOW_SAME_BPM: f64 = 0.35;

/// How much a change of local tempo costs between neighbouring windows, per
/// unit of log tempo, against window scores normalised to 1. A real change
/// (a step, a ramp) holds for several windows and pays once; one window that
/// reads a fill as 3:2 or 4:3 the tempo cannot pay to go there and back.
const FOLLOW_JUMP_COST: f64 = 2.5;

/// Autocorrelation scores of `flux[from..to]` for each lag in `lo..=hi`
/// (the beat, plus some of its bar), normalised to a best of 1.
fn lag_scores(flux: &[f64], from: usize, to: usize, lo: usize, hi: usize) -> Option<Vec<f64>> {
    if to <= from + hi * 2 {
        return None;
    }
    let ac = |lag: usize| -> f64 {
        let end = to.saturating_sub(lag);
        if end <= from {
            return 0.0;
        }
        (from..end).map(|i| flux[i] * flux[i + lag]).sum::<f64>() / (end - from) as f64
    };
    let scores: Vec<f64> = (lo..=hi).map(|lag| ac(lag) + 0.25 * ac(2 * lag)).collect();
    let best = scores.iter().copied().fold(0.0, f64::max);
    if best <= 0.0 {
        return None;
    }
    Some(scores.into_iter().map(|score| (score / best).max(0.0)).collect())
}

/// The tempo curve, in frames per beat for every frame: the local tempo of
/// windows around the song's, chosen together (Viterbi) so that a stray
/// window does not jump to a wrong tempo, and joined linearly.
fn period_curve(flux: &[f64], fps: f64, song_period_frames: f64) -> Option<Vec<f64>> {
    let window = (FOLLOW_WINDOW_SECONDS * fps).round() as usize;
    let hop = (FOLLOW_HOP_SECONDS * fps).round().max(1.0) as usize;
    if flux.len() < window {
        return None;
    }
    let lo = (song_period_frames / LOCAL_RANGE).floor().max(2.0) as usize;
    let hi = (song_period_frames * LOCAL_RANGE).ceil() as usize;
    let mut centers = Vec::new();
    let mut windows: Vec<Vec<f64>> = Vec::new();
    let mut from = 0;
    while from + window <= flux.len() {
        if let Some(scores) = lag_scores(flux, from, from + window, lo, hi) {
            centers.push(from + window / 2);
            windows.push(scores);
        }
        from += hop;
    }
    if windows.is_empty() {
        return None;
    }
    let lags = hi - lo + 1;
    let jump: Vec<Vec<f64>> = (0..lags)
        .map(|a| {
            (0..lags)
                .map(|b| FOLLOW_JUMP_COST * (((lo + a) as f64) / ((lo + b) as f64)).ln().abs())
                .collect()
        })
        .collect();
    let mut total = windows[0].clone();
    let mut back: Vec<Vec<usize>> = vec![vec![0; lags]];
    for scores in &windows[1..] {
        let mut next = vec![0.0; lags];
        let mut from_lag = vec![0; lags];
        for (lag, value) in next.iter_mut().enumerate() {
            let (best, best_value) = (0..lags)
                .map(|previous| (previous, total[previous] - jump[lag][previous]))
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .unwrap_or((lag, 0.0));
            *value = best_value + scores[lag];
            from_lag[lag] = best;
        }
        total = next;
        back.push(from_lag);
    }
    let mut path = vec![0; windows.len()];
    let mut lag = (0..lags).max_by(|a, b| total[*a].total_cmp(&total[*b])).unwrap_or(0);
    for i in (0..windows.len()).rev() {
        path[i] = lag;
        lag = back[i][lag];
    }
    let periods: Vec<f64> = path
        .iter()
        .zip(&windows)
        .map(|(&index, scores)| {
            let mut period = (lo + index) as f64;
            if index > 0 && index + 1 < scores.len() {
                let (left, middle, right) = (scores[index - 1], scores[index], scores[index + 1]);
                let denominator = left - 2.0 * middle + right;
                if denominator.abs() > 1e-12 {
                    period += (0.5 * (left - right) / denominator).clamp(-0.5, 0.5);
                }
            }
            period
        })
        .collect();
    let smooth: Vec<f64> = (0..periods.len())
        .map(|i| median(&periods[i.saturating_sub(1)..(i + 2).min(periods.len())]))
        .collect();
    let mut curve = vec![0.0; flux.len()];
    let mut k = 0;
    for (frame, value) in curve.iter_mut().enumerate() {
        while k + 1 < centers.len() && centers[k + 1] <= frame {
            k += 1;
        }
        *value = if frame <= centers[0] {
            smooth[0]
        } else if k + 1 >= centers.len() {
            smooth[smooth.len() - 1]
        } else {
            let (a, b) = (centers[k] as f64, centers[k + 1] as f64);
            let x = (frame as f64 - a) / (b - a);
            smooth[k] + (smooth[k + 1] - smooth[k]) * x
        };
    }
    Some(curve)
}

/// Ellis' tracker with a tempo that moves: each beat is held to the local
/// period of the curve instead of one period for the whole song.
fn track_beats_following(envelope: &[f64], curve: &[f64]) -> Vec<usize> {
    let n = envelope.len();
    if n == 0 || curve.len() != n {
        return Vec::new();
    }
    let mut score = vec![0.0_f64; n];
    let mut back = vec![usize::MAX; n];
    for t in 0..n {
        let period = curve[t].max(2.0);
        let reach_far = (2.0 * period).round() as usize;
        let reach_near = (period / 2.0).round().max(1.0) as usize;
        let mut best = 0.0;
        let mut best_previous = usize::MAX;
        if t >= reach_near {
            for previous in t.saturating_sub(reach_far)..=(t - reach_near) {
                let ratio = (t - previous) as f64 / period;
                let candidate = score[previous] - TIGHTNESS * ratio.ln().powi(2);
                if best_previous == usize::MAX || candidate > best {
                    best = candidate;
                    best_previous = previous;
                }
            }
        }
        if best_previous != usize::MAX && best > 0.0 {
            score[t] = envelope[t] + best;
            back[t] = best_previous;
        } else {
            score[t] = envelope[t];
        }
    }
    let tail = curve[n - 1].round() as usize + 1;
    let mut frame = (n.saturating_sub(tail)..n)
        .max_by(|a, b| score[*a].total_cmp(&score[*b]))
        .unwrap_or(n - 1);
    let mut beats = vec![frame];
    while back[frame] != usize::MAX {
        frame = back[frame];
        beats.push(frame);
    }
    beats.reverse();
    let strong = |frame: usize| {
        envelope[frame.saturating_sub(2)..(frame + 3).min(n)]
            .iter()
            .any(|v| *v > 0.5)
    };
    while beats.first().is_some_and(|f| !strong(*f)) {
        beats.remove(0);
    }
    while beats.last().is_some_and(|f| !strong(*f)) {
        beats.pop();
    }
    beats
}

/// A beat's time, moved to the onset peak next to it (to a fraction of a
/// frame) when there is one.
fn refined_seconds(flux: &[f64], frame: usize, rate: f64) -> f64 {
    let from = frame.saturating_sub(PEAK_SEARCH_FRAMES);
    let to = (frame + PEAK_SEARCH_FRAMES + 1).min(flux.len());
    let peak = (from..to)
        .max_by(|a, b| flux[*a].total_cmp(&flux[*b]))
        .unwrap_or(frame);
    if flux[peak] <= 0.5 {
        return frame_seconds(frame, rate);
    }
    let mut position = peak as f64;
    if peak > 0 && peak + 1 < flux.len() {
        let (left, middle, right) = (flux[peak - 1], flux[peak], flux[peak + 1]);
        let denominator = left - 2.0 * middle + right;
        if denominator.abs() > 1e-12 {
            position += (0.5 * (left - right) / denominator).clamp(-0.5, 0.5);
        }
    }
    (position * HOP as f64 + (FRAME / 2) as f64) / rate + BEAT_DELAY_SECONDS
}

/// Least squares of `times` on their indices: (time of index 0, period, the
/// largest distance of a beat from that line).
fn line_through(times: &[f64]) -> (f64, f64, f64) {
    let n = times.len() as f64;
    let mean_k = (n - 1.0) / 2.0;
    let mean_t = times.iter().sum::<f64>() / n;
    let (mut covariance, mut variance) = (0.0, 0.0);
    for (k, t) in times.iter().enumerate() {
        covariance += (k as f64 - mean_k) * (t - mean_t);
        variance += (k as f64 - mean_k).powi(2);
    }
    let period = if variance > 0.0 { covariance / variance } else { 0.0 };
    let intercept = mean_t - period * mean_k;
    let error = times
        .iter()
        .enumerate()
        .map(|(k, t)| (t - (intercept + period * k as f64)).abs())
        .fold(0.0, f64::max);
    (intercept, period, error)
}

/// Bars per window when reading the meter, and the step between windows.
const METER_WINDOW_BARS: usize = 6;
/// Another meter (3/4 in a 4/4 song) wins a window when its accent pattern
/// stands out this much more than the song's own.
const METER_SWITCH_RATIO: f64 = 2.0;
/// The bar line moves (a short bar thrown in) when the downbeat accent on
/// another beat beats the current one by this much.
const PHASE_SWITCH_RATIO: f64 = 2.0;
/// Below this accent contrast (a share of the mean accent) the low end says
/// nothing about the bar: the meter stays.
const METER_MIN_CONTRAST: f64 = 0.3;
/// A meter or bar-line change must hold this many windows (bars) to count.
const METER_MIN_WINDOWS: usize = 4;

/// How much beat `p` of every `meter` beats (counted from `origin`) stands
/// out in `accents[from..to]`: its mean over the mean of the rest.
fn meter_contrast(accents: &[f64], from: usize, to: usize, meter: usize, origin: usize, p: usize) -> f64 {
    let (mut on, mut on_n, mut off, mut off_n) = (0.0, 0, 0.0, 0);
    for (i, accent) in accents.iter().enumerate().take(to).skip(from) {
        if (i + meter * 64 - origin % meter) % meter == p {
            on += accent;
            on_n += 1;
        } else {
            off += accent;
            off_n += 1;
        }
    }
    if on_n == 0 || off_n == 0 {
        return 0.0;
    }
    let off = off / off_n as f64;
    on / on_n as f64 - off
}

/// The downbeats (indices into the beats), following the meter: the song's
/// own (`meter`, from `phase`) unless the low end clearly says another meter
/// (3 against 4) or a bar line that moved (a 2/4 bar thrown in).
fn bar_downbeats(accents: &[f64], meter: usize, phase: usize) -> Vec<usize> {
    let n = accents.len();
    let regular = || (phase..n).step_by(meter.max(1)).collect::<Vec<usize>>();
    if meter < 2 || n < phase + meter * METER_WINDOW_BARS * 2 {
        return regular();
    }
    let alternative = match meter {
        4 => Some(3),
        3 => Some(4),
        6 => Some(4),
        _ => None,
    };
    let mean_accent = accents.iter().sum::<f64>() / n as f64;
    // (meter, beat of the bar line counted from `phase`) per window.
    let mut states: Vec<(usize, usize, usize)> = Vec::new(); // (window start, meter, offset)
    let mut current = (meter, 0_usize);
    let window = meter * METER_WINDOW_BARS;
    let mut from = phase;
    while from + window <= n {
        let to = from + window;
        let best_of = |m: usize| {
            (0..m)
                .map(|p| (p, meter_contrast(accents, from, to, m, phase, p)))
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .unwrap_or((0, 0.0))
        };
        let (base_p, base_score) = best_of(meter);
        let held = if current.0 == meter {
            meter_contrast(accents, from, to, meter, phase, current.1)
        } else {
            0.0
        };
        // Half a bar away (kick on 1 and 3 looks the same from either) needs
        // far more to move the bar line.
        let needed = if current.0 == meter && meter % 2 == 0 && (base_p + meter - current.1) % meter == meter / 2 {
            PHASE_SWITCH_RATIO * 1.75
        } else {
            PHASE_SWITCH_RATIO
        };
        let clear = base_score > METER_MIN_CONTRAST * mean_accent;
        // The bar line only moves by half a bar (a 2/4 bar thrown in): a shift
        // of one beat is the tracker or a syncopated kick, and would leave a
        // false 5/4 or 3/4 bar in a song that never changes meter.
        let shift = (base_p + meter - current.1) % meter;
        let half_bar = meter % 2 == 0 && shift == meter / 2;
        let mut next = if current.0 == meter && (held * needed >= base_score || !clear || (shift != 0 && !half_bar)) {
            current
        } else {
            (meter, base_p)
        };
        if let Some(other) = alternative {
            let (alt_p, alt_score) = best_of(other);
            if alt_score > METER_MIN_CONTRAST * mean_accent && alt_score > base_score.max(0.0) * METER_SWITCH_RATIO {
                next = (other, alt_p);
            } else if current.0 == other {
                next = (meter, base_p);
            }
        }
        states.push((from, next.0, next.1));
        current = next;
        from += meter;
    }
    // Short-lived states are noise: they keep the state before them.
    let mut runs: Vec<(usize, usize, usize, usize)> = Vec::new(); // (first window, count, meter, offset)
    for (index, &(_, m, p)) in states.iter().enumerate() {
        match runs.last_mut() {
            Some(run) if run.2 == m && run.3 == p => run.1 += 1,
            _ => runs.push((index, 1, m, p)),
        }
    }
    let mut kept: Vec<(usize, usize, usize)> = Vec::new(); // (first beat, meter, offset)
    for (index, &(first_window, count, m, p)) in runs.iter().enumerate() {
        if index > 0 && count < METER_MIN_WINDOWS {
            continue;
        }
        let first_beat = if kept.is_empty() {
            phase
        } else {
            states[first_window].0 + window / 2
        };
        match kept.last() {
            Some(&(_, km, kp)) if km == m && kp == p => {}
            _ => kept.push((first_beat, m, p)),
        }
    }
    if kept.len() <= 1 && kept.first().is_none_or(|&(_, m, p)| m == meter && p == 0) {
        return regular();
    }
    // Downbeats of each stretch of meter; where one hands over to the next,
    // the bar line is placed where the accents say (a few bars either way).
    let downbeats_of = |m: usize, p: usize, from: usize, to: usize| -> Vec<usize> {
        (from..to)
            .filter(|&i| (i + m * 64 - phase % m) % m == p)
            .collect()
    };
    let mut bounds: Vec<usize> = kept.iter().map(|k| k.0).collect();
    bounds.push(n);
    for k in 1..kept.len() {
        let (_, m0, p0) = kept[k - 1];
        let (_, m1, p1) = kept[k];
        let reach = 2 * meter;
        let lo = bounds[k].saturating_sub(reach).max(bounds[k - 1] + 1);
        let hi = (bounds[k] + reach).min(bounds[k + 1].saturating_sub(1));
        let mean = accents.iter().sum::<f64>() / n as f64;
        let mut best = (f64::NEG_INFINITY, bounds[k]);
        for b in lo..=hi.max(lo) {
            let score: f64 = downbeats_of(m0, p0, lo.saturating_sub(reach), b)
                .into_iter()
                .chain(downbeats_of(m1, p1, b, (hi + reach).min(n)))
                .map(|i| accents[i] - mean)
                .sum();
            if score > best.0 {
                best = (score, b);
            }
        }
        bounds[k] = best.1;
    }
    let mut downbeats: Vec<usize> = Vec::new();
    for (k, &(_, m, p)) in kept.iter().enumerate() {
        for i in downbeats_of(m, p, bounds[k], bounds[k + 1]) {
            // A bar needs two beats at least.
            if downbeats.last().is_some_and(|&last| i < last + 2) {
                continue;
            }
            // Where the bar line moved half a bar later, the long bar is a
            // whole bar plus a 2/4 one.
            if let Some(&last) = downbeats.last() {
                if m == meter && meter % 2 == 0 && i - last == meter + meter / 2 {
                    downbeats.push(last + meter);
                }
            }
            downbeats.push(i);
        }
    }
    downbeats
}

/// The song's tempo followed bar by bar: beats tracked with a tempo that
/// moves, then cut into stretches of whole bars whose beats all stay on one
/// tempo's grid. A step change gives two stretches; a ritardando, a stair of
/// them (the review's «simplified» level turns it into a ramp).
fn follow_tempo(
    envelope: &Envelope,
    rate: f64,
    song_period_seconds: f64,
    beats_per_bar: usize,
) -> Option<Vec<TempoSegment>> {
    let flux = &envelope.flux;
    let fps = rate / HOP as f64;
    let curve = period_curve(flux, fps, song_period_seconds * fps)?;
    let frames = track_beats_following(flux, &curve);
    if frames.len() < MIN_BEATS {
        return None;
    }
    let times: Vec<f64> = frames.iter().map(|&frame| refined_seconds(flux, frame, rate)).collect();
    let bpb = beats_per_bar.max(1);
    // Stretches of whole bars from `phase`, as long as one tempo holds every
    // beat: (first bar, bars).
    let stretches_from = |phase: usize| -> Vec<(usize, usize)> {
        let beats = &times[phase..];
        if beats.len() < bpb * 2 {
            return Vec::new();
        }
        let total_bars = (beats.len() - 1) / bpb;
        let mut stretches = Vec::new();
        let mut first = 0;
        while first < total_bars {
            let mut bars = 1;
            while first + bars < total_bars {
                let next = &beats[first * bpb..=(first + bars + 1) * bpb];
                if line_through(next).2 > FOLLOW_MAX_ERROR_SECONDS {
                    break;
                }
                bars += 1;
            }
            stretches.push((first, bars));
            first += bars;
        }
        stretches
    };
    // Beat 1: where the low end hits hardest. Kick on 1 and 3 makes two
    // phases look alike; the tempo changes on a bar line, so of the strong
    // phases the one that explains the song with the fewest stretches wins.
    let totals = downbeat_totals(&envelope.low, &frames, bpb);
    let strongest = totals.iter().copied().fold(0.0, f64::max);
    let (phase, stretches) = (0..bpb.min(times.len()))
        .filter(|&phase| totals[phase] >= 0.7 * strongest)
        .map(|phase| (phase, stretches_from(phase)))
        .filter(|(_, stretches)| !stretches.is_empty())
        .min_by(|a, b| {
            a.1.len()
                .cmp(&b.1.len())
                .then(totals[b.0].total_cmp(&totals[a.0]))
        })?;
    let _ = stretches;
    // The bars, with the meter changes the low end shows (a 2/4 bar thrown
    // in, a 3/4 bridge): beat indices into `times` of every downbeat.
    let accents: Vec<f64> = frames
        .iter()
        .map(|&frame| {
            envelope.low[frame.saturating_sub(2)..(frame + 3).min(envelope.low.len())]
                .iter()
                .copied()
                .fold(0.0, f64::max)
        })
        .collect();
    let downbeats = bar_downbeats(&accents, bpb, phase);
    if downbeats.len() < 2 {
        return None;
    }

    // Stretches of whole bars (first bar, bars): one meter, and every beat
    // on one tempo's grid.
    let bar_len = |bar: usize| downbeats[bar + 1] - downbeats[bar];
    let total_bars = downbeats.len() - 1;
    let mut stretches: Vec<(usize, usize)> = Vec::new();
    let mut first = 0;
    while first < total_bars {
        let mut bars = 1;
        while first + bars < total_bars && bar_len(first + bars) == bar_len(first) {
            let span = &times[downbeats[first]..=downbeats[first + bars + 1]];
            if line_through(span).2 > FOLLOW_MAX_ERROR_SECONDS {
                break;
            }
            bars += 1;
        }
        stretches.push((first, bars));
        first += bars;
    }

    let mut segments: Vec<TempoSegment> = Vec::new();
    for (index, &(first, bars)) in stretches.iter().enumerate() {
        let last = index + 1 == stretches.len();
        let meter = bar_len(first);
        // The last stretch runs to the last beat, its final bar maybe short.
        let to = if last && meter == bpb { times.len() - 1 } else { downbeats[first + bars] };
        let span = &times[downbeats[first]..=to];
        let (intercept, period, _) = line_through(span);
        if !(period > 0.0) {
            return None;
        }
        let bpm = (60.0 / period * 100.0).round() / 100.0;
        let bars = if to > downbeats[first + bars] {
            ((span.len() - 1) as f64 / meter as f64).ceil().max(1.0) as u32
        } else {
            bars as u32
        };
        match segments.last_mut() {
            Some(previous)
                if (previous.bpm - bpm).abs() < FOLLOW_SAME_BPM
                    && previous.beats_per_bar as usize == meter =>
            {
                // One tempo after all: the stretches join, at their average.
                let end = intercept + period * (span.len() - 1) as f64;
                let full = (span.len() - 1) as f64 + f64::from(previous.bars) * meter as f64;
                previous.bpm = (60.0 * full / (end - previous.start_seconds) * 100.0).round() / 100.0;
                previous.bars += bars;
            }
            _ => segments.push(TempoSegment {
                start_seconds: intercept,
                bpm,
                beats_per_bar: meter as u32,
                beat_unit: 4,
                bars,
                end_bpm: None,
            }),
        }
    }
    Some(absorb_tempo_glitches(segments, bpb))
}

/// A stretch this short (bars) that leaves the tempo around it is a misread
/// (a fill, a break, a crash with nothing after it), not a tempo change.
const GLITCH_MAX_BARS: u32 = 2;
/// How far (as a fraction) such a stretch must stray from both neighbours.
const GLITCH_MIN_FRACTION: f64 = 0.03;

/// Folds the misread stretches into the stretch before, which keeps its
/// tempo through them (the next stretch still starts where it was found). A
/// ritardando's short steps (between their neighbours) and meter changes are
/// kept.
fn absorb_tempo_glitches(mut segments: Vec<TempoSegment>, meter: usize) -> Vec<TempoSegment> {
    // A lone bar of a meter the song never uses (5/4 or 7/4 in a 4/4 song)
    // is a beat the tracker missed or added, not a meter change.
    let usual = |beats: u32| {
        let beats = beats as usize;
        beats == meter || beats == 2 || (meter == 4 && beats == 3) || ((meter == 3 || meter == 6) && beats == 4)
    };
    let mut index = 1;
    while index < segments.len() {
        if segments[index].bars <= 1 && !usual(segments[index].beats_per_bar) {
            segments[index - 1].bars += 1;
            segments.remove(index);
        } else {
            index += 1;
        }
    }
    let mut index = 1;
    while index + 1 < segments.len() {
        let (previous, current, next) = (&segments[index - 1], &segments[index], &segments[index + 1]);
        let strays = |other: f64| (current.bpm - other).abs() > GLITCH_MIN_FRACTION * other;
        let between = (current.bpm - previous.bpm) * (next.bpm - current.bpm) >= 0.0;
        let glitch = current.bars <= GLITCH_MAX_BARS
            && current.beats_per_bar == previous.beats_per_bar
            && strays(previous.bpm)
            && strays(next.bpm)
            && !between;
        if glitch {
            segments[index - 1].bars += segments[index].bars;
            segments.remove(index);
        } else {
            index += 1;
        }
    }
    segments
}

struct GridFit {
    intercept: f64,
    period: f64,
    /// RMS distance of the beats that fit.
    rms: f64,
    /// How many beats fit.
    inliers: usize,
}

/// Fit the beats to a regular grid: each beat gets the grid index nearest to
/// it (so a beat the tracker skipped or doubled does not bend the line), then
/// least squares, then again without the beats that land far off it.
fn fit_grid(times: &[f64], guess: f64) -> GridFit {
    let least_squares = |points: &[(f64, f64)]| -> Option<(f64, f64)> {
        let n = points.len() as f64;
        let mean_k = points.iter().map(|p| p.0).sum::<f64>() / n;
        let mean_t = points.iter().map(|p| p.1).sum::<f64>() / n;
        let (mut covariance, mut variance) = (0.0, 0.0);
        for (k, t) in points {
            covariance += (k - mean_k) * (t - mean_t);
            variance += (k - mean_k).powi(2);
        }
        (variance > 0.0).then(|| {
            let period = covariance / variance;
            (mean_t - period * mean_k, period)
        })
    };
    let mut period = guess;
    let mut intercept = times[0];
    let residual = |t: f64, intercept: f64, period: f64| {
        let k = ((t - intercept) / period).round();
        (k, t - (intercept + k * period))
    };
    // Twice on every beat: the first pass's period sharpens the indices.
    for _ in 0..2 {
        let points: Vec<(f64, f64)> = times
            .iter()
            .map(|&t| (residual(t, intercept, period).0, t))
            .collect();
        if let Some((i, p)) = least_squares(&points) {
            intercept = i;
            period = p;
        }
    }
    // Then without the stray beats: further than 2.5 robust deviations.
    let mut deviations: Vec<f64> = times
        .iter()
        .map(|&t| residual(t, intercept, period).1.abs())
        .collect();
    deviations.sort_by(f64::total_cmp);
    let mad = deviations[deviations.len() / 2] * 1.4826;
    let limit = (2.5 * mad).max(MIN_OUTLIER_SECONDS);
    let kept: Vec<(f64, f64)> = times
        .iter()
        .filter_map(|&t| {
            let (k, r) = residual(t, intercept, period);
            (r.abs() <= limit).then_some((k, t))
        })
        .collect();
    if kept.len() >= 2 {
        if let Some((i, p)) = least_squares(&kept) {
            intercept = i;
            period = p;
        }
    }
    let rms = (kept
        .iter()
        .map(|&(k, t)| (t - (intercept + k * period)).powi(2))
        .sum::<f64>()
        / kept.len().max(1) as f64)
        .sqrt();
    GridFit {
        intercept,
        period,
        rms,
        inliers: kept.len(),
    }
}

/// The coarsest of whole, half and tenth BPM within the tolerance, else two
/// decimals.
fn round_bpm(bpm: f64) -> f64 {
    for step in [1.0, 0.5, 0.1] {
        let rounded = (bpm / step).round() * step;
        if (rounded - bpm).abs() <= ROUNDING_TOLERANCE_BPM {
            return (rounded * 100.0).round() / 100.0;
        }
    }
    (bpm * 100.0).round() / 100.0
}

/// The best tempo candidates (BPM, score), for the example's `TEMPOGRAM=1`
/// dump. Not part of the analysis API.
#[doc(hidden)]
pub fn debug_tempogram(samples: &[f32], sample_rate: u32) -> Vec<(f64, f64, f64)> {
    let (signal, rate) = decimate(samples, f64::from(sample_rate.max(1)));
    let envelope = onset_envelope(&signal, rate);
    let fps = rate / HOP as f64;
    let flux = &envelope.flux;
    let autocorrelation = |lag: usize| -> f64 {
        if lag == 0 || lag >= flux.len() {
            return 0.0;
        }
        let pairs = flux.len() - lag;
        flux[..pairs]
            .iter()
            .zip(&flux[lag..])
            .map(|(a, b)| a * b)
            .sum::<f64>()
            / pairs as f64
    };
    let min_lag = (60.0 / 240.0 * fps).floor() as usize;
    let max_lag = (60.0 / 40.0 * fps).ceil() as usize;
    let mut peaks: Vec<(f64, f64, f64)> = Vec::new();
    for lag in min_lag + 1..max_lag {
        let (a, b, c) = (
            autocorrelation(lag - 1),
            autocorrelation(lag),
            autocorrelation(lag + 1),
        );
        if b > a && b >= c {
            peaks.push((60.0 * fps / lag as f64, b, b));
        }
    }
    peaks.sort_by(|x, y| y.1.total_cmp(&x.1));
    peaks.truncate(8);
    peaks
}

struct Envelope {
    /// Spectral flux, normalised (mean 0, unit deviation, negatives cut).
    flux: Vec<f64>,
    /// Flux of the low end only, for beat 1.
    low: Vec<f64>,
}

fn onset_envelope(signal: &[f32], rate: f64) -> Envelope {
    if signal.len() < FRAME * 2 {
        return Envelope {
            flux: Vec::new(),
            low: Vec::new(),
        };
    }
    let window: Vec<f32> = (0..FRAME)
        .map(|i| (0.5 - 0.5 * (std::f64::consts::TAU * i as f64 / FRAME as f64).cos()) as f32)
        .collect();
    let bin_hz = rate / FRAME as f64;
    let low_bin = ((FLUX_MIN_HZ / bin_hz).ceil() as usize).max(1);
    let high_bin = ((FLUX_MAX_HZ / bin_hz).floor() as usize).min(FRAME / 2);
    let bass_bin = ((LOW_MAX_HZ / bin_hz).floor() as usize).max(low_bin + 1);

    let frames = (signal.len() - FRAME) / HOP + 1;
    let mut flux = vec![0.0; frames];
    let mut low = vec![0.0; frames];
    let mut previous = vec![0.0_f64; high_bin + 1];
    let mut re = vec![0.0_f32; FRAME];
    let mut im = vec![0.0_f32; FRAME];
    for frame in 0..frames {
        let start = frame * HOP;
        for i in 0..FRAME {
            re[i] = signal[start + i] * window[i];
            im[i] = 0.0;
        }
        fft(&mut re, &mut im);
        let (mut total, mut bass) = (0.0, 0.0);
        for bin in low_bin..=high_bin {
            let magnitude = f64::from(re[bin] * re[bin] + im[bin] * im[bin]).sqrt();
            // Log compression: a soft hi-hat and a loud kick both count.
            let level = (1.0 + 1000.0 * magnitude).ln();
            let rise = (level - previous[bin]).max(0.0);
            previous[bin] = level;
            total += rise;
            if bin <= bass_bin {
                bass += rise;
            }
        }
        if frame > 0 {
            flux[frame] = total;
            low[frame] = bass;
        }
    }
    Envelope {
        flux: normalise(subtract_local_mean(&flux, 43)),
        low: normalise(subtract_local_mean(&low, 43)),
    }
}

/// Remove the slow level changes (a chorus is louder than a verse), keep the
/// onsets.
fn subtract_local_mean(values: &[f64], half_window: usize) -> Vec<f64> {
    let mut prefix = vec![0.0; values.len() + 1];
    for (i, value) in values.iter().enumerate() {
        prefix[i + 1] = prefix[i] + value;
    }
    (0..values.len())
        .map(|i| {
            let from = i.saturating_sub(half_window);
            let to = (i + half_window + 1).min(values.len());
            let mean = (prefix[to] - prefix[from]) / (to - from) as f64;
            (values[i] - mean).max(0.0)
        })
        .collect()
}

fn normalise(values: Vec<f64>) -> Vec<f64> {
    let n = values.len().max(1) as f64;
    let mean = values.iter().sum::<f64>() / n;
    let deviation = (values.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / n).sqrt();
    if deviation <= 0.0 {
        return values;
    }
    values.iter().map(|v| v / deviation).collect()
}

/// The tempo `scoring` picks, in BPM, for the example's parameter sweep.
/// Not part of the analysis API.
#[doc(hidden)]
pub fn debug_pick_tempo(samples: &[f32], sample_rate: u32, scoring: TempoScoring) -> Option<f64> {
    let (signal, rate) = decimate(samples, f64::from(sample_rate.max(1)));
    let envelope = onset_envelope(&signal, rate);
    let fps = rate / HOP as f64;
    estimate_period(&envelope.flux, fps, scoring).map(|(period, _)| 60.0 * fps / period)
}

/// The beat period in frames and how much the winning peak stands out of the
/// tempogram (peak over median, in deviations).
fn estimate_period(envelope: &[f64], fps: f64, scoring: TempoScoring) -> Option<(f64, f64)> {
    let min_lag = (60.0 / MAX_BPM * fps).floor() as usize;
    let max_lag = (60.0 / MIN_BPM * fps).ceil() as usize;
    if envelope.len() < max_lag * 4 {
        return None;
    }
    let autocorrelation = |lag: usize| -> f64 {
        if lag == 0 || lag >= envelope.len() {
            return 0.0;
        }
        let pairs = envelope.len() - lag;
        envelope[..pairs]
            .iter()
            .zip(&envelope[lag..])
            .map(|(a, b)| a * b)
            .sum::<f64>()
            / pairs as f64
    };
    let scores: Vec<(usize, f64)> = (min_lag..=max_lag)
        .map(|lag| {
            let comb = autocorrelation(lag)
                + scoring.double_weight * autocorrelation(2 * lag)
                + scoring.quadruple_weight * autocorrelation(4 * lag);
            let bpm = 60.0 * fps / lag as f64;
            let octaves = (bpm / scoring.center_bpm).log2() / scoring.octaves;
            (lag, comb * (-0.5 * octaves * octaves).exp())
        })
        .collect();
    let (best_index, &(best_lag, best)) = scores
        .iter()
        .enumerate()
        .max_by(|a, b| a.1 .1.total_cmp(&b.1 .1))?;
    if best <= 0.0 {
        return None;
    }
    // Sub-frame period by parabolic interpolation.
    let period = match (
        scores.get(best_index.wrapping_sub(1)),
        scores.get(best_index + 1),
    ) {
        (Some(&(_, left)), Some(&(_, right))) => {
            let denominator = left - 2.0 * best + right;
            if denominator.abs() > 1e-12 {
                best_lag as f64 + (0.5 * (left - right) / denominator).clamp(-0.5, 0.5)
            } else {
                best_lag as f64
            }
        }
        _ => best_lag as f64,
    };
    let mut values: Vec<f64> = scores.iter().map(|s| s.1).collect();
    values.sort_by(f64::total_cmp);
    let median = values[values.len() / 2];
    let deviation =
        (values.iter().map(|v| (v - median).powi(2)).sum::<f64>() / values.len() as f64).sqrt();
    let contrast = if deviation > 0.0 {
        (best - median) / deviation
    } else {
        0.0
    };
    Some((period, contrast))
}

/// Ellis' dynamic-programming beat tracker: the frames of the beats.
fn track_beats(envelope: &[f64], period: f64) -> Vec<usize> {
    let n = envelope.len();
    if n == 0 || period < 2.0 {
        return Vec::new();
    }
    let mut score = vec![0.0_f64; n];
    let mut back = vec![usize::MAX; n];
    let reach_far = (2.0 * period).round() as usize;
    let reach_near = (period / 2.0).round().max(1.0) as usize;
    for t in 0..n {
        let mut best = 0.0;
        let mut best_previous = usize::MAX;
        if t >= reach_near {
            let from = t.saturating_sub(reach_far);
            for previous in from..=(t - reach_near) {
                let ratio = (t - previous) as f64 / period;
                let candidate = score[previous] - TIGHTNESS * ratio.ln().powi(2);
                if best_previous == usize::MAX || candidate > best {
                    best = candidate;
                    best_previous = previous;
                }
            }
        }
        if best_previous != usize::MAX && best > 0.0 {
            score[t] = envelope[t] + best;
            back[t] = best_previous;
        } else {
            score[t] = envelope[t];
        }
    }
    // End on the best-scoring frame of the last period.
    let tail_from = n.saturating_sub(period.round() as usize + 1);
    let mut frame = (tail_from..n)
        .max_by(|a, b| score[*a].total_cmp(&score[*b]))
        .unwrap_or(n - 1);
    let mut beats = vec![frame];
    while back[frame] != usize::MAX {
        frame = back[frame];
        beats.push(frame);
    }
    beats.reverse();
    // Leading/trailing silence: drop beats sitting on no onset at all.
    let strong = |frame: usize| {
        envelope[frame.saturating_sub(2)..(frame + 3).min(n)]
            .iter()
            .any(|v| *v > 0.5)
    };
    while beats.first().is_some_and(|f| !strong(*f)) {
        beats.remove(0);
    }
    while beats.last().is_some_and(|f| !strong(*f)) {
        beats.pop();
    }
    beats
}

/// The low-end onset each beat phase (0..beats_per_bar) carries.
fn downbeat_totals(low: &[f64], beats: &[usize], beats_per_bar: usize) -> Vec<f64> {
    let mut totals = vec![0.0; beats_per_bar.max(1)];
    for (index, &frame) in beats.iter().enumerate() {
        let around = low[frame.saturating_sub(2)..(frame + 3).min(low.len())]
            .iter()
            .copied()
            .fold(0.0, f64::max);
        totals[index % beats_per_bar.max(1)] += around;
    }
    totals
}

/// The beat phase (0..beats_per_bar) whose beats carry the most low-end
/// onset: kick and bass land on beat 1 more than anywhere else.
fn downbeat_phase(low: &[f64], beats: &[usize], beats_per_bar: usize) -> usize {
    if beats_per_bar <= 1 {
        return 0;
    }
    downbeat_totals(low, beats, beats_per_bar)
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.total_cmp(b.1))
        .map(|(phase, _)| phase)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 44_100;

    /// A drum loop: kick on 1 and 3, snare on 2 and 4, hats in eighths, at
    /// `bpm` for `bars` 4/4 bars, starting at `start` seconds.
    fn drum_loop(bpm: f64, bars: usize, start: f64) -> Vec<f32> {
        let beat = 60.0 / bpm;
        let length = ((start + bars as f64 * 4.0 * beat + 1.0) * f64::from(RATE)) as usize;
        let mut out = vec![0.0_f32; length];
        let mut seed = 7_u32;
        let mut noise = move || {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            ((seed >> 16) as f32 / 32_768.0) - 1.0
        };
        let mut hit = |at: f64, kind: u8| {
            let begin = (at * f64::from(RATE)) as usize;
            for i in 0..(0.15 * f64::from(RATE)) as usize {
                let Some(sample) = out.get_mut(begin + i) else {
                    break;
                };
                let t = i as f64 / f64::from(RATE);
                *sample += match kind {
                    // Kick: a falling sine.
                    0 => {
                        (0.9 * (-t / 0.05).exp()
                            * (std::f64::consts::TAU * (50.0 + 80.0 * (-t / 0.02).exp()) * t).sin())
                            as f32
                    }
                    // Snare: noise burst.
                    1 => 0.5 * (-t / 0.04).exp() as f32 * noise(),
                    // Hat: short quiet noise.
                    _ => 0.15 * (-t / 0.01).exp() as f32 * noise(),
                };
            }
        };
        for bar in 0..bars {
            for eighth in 0..8 {
                let at = start + (bar * 4) as f64 * beat + eighth as f64 * beat / 2.0;
                if eighth % 4 == 0 {
                    hit(at, 0);
                } else if eighth % 4 == 2 {
                    hit(at, 1);
                }
                hit(at, 2);
            }
        }
        out
    }

    /// The same kit, on beats placed anywhere (a tempo that moves).
    fn drums_at(beats: &[f64]) -> Vec<f32> {
        let end = beats.last().copied().unwrap_or(0.0) + 1.5;
        let mut out = vec![0.0_f32; (end * f64::from(RATE)) as usize];
        let mut seed = 11_u32;
        let mut noise = move || {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            ((seed >> 16) as f32 / 32_768.0) - 1.0
        };
        let mut hit = |at: f64, kind: u8| {
            let begin = (at * f64::from(RATE)) as usize;
            for i in 0..(0.15 * f64::from(RATE)) as usize {
                let Some(sample) = out.get_mut(begin + i) else { break };
                let t = i as f64 / f64::from(RATE);
                *sample += match kind {
                    0 => (0.9 * (-t / 0.05).exp()
                        * (std::f64::consts::TAU * (50.0 + 80.0 * (-t / 0.02).exp()) * t).sin())
                        as f32,
                    1 => 0.5 * (-t / 0.04).exp() as f32 * noise(),
                    _ => 0.15 * (-t / 0.01).exp() as f32 * noise(),
                };
            }
        };
        for (index, &at) in beats.iter().enumerate() {
            hit(at, if index % 2 == 0 { 0 } else { 1 });
            hit(at, 2);
            if let Some(next) = beats.get(index + 1) {
                hit((at + next) / 2.0, 2);
            }
        }
        out
    }

    /// Beat times of a tempo going linearly (per beat) from `from` to `to`
    /// BPM over `ramp_bars`, after `steady_bars` at `from`.
    fn ramp_beats(from: f64, to: f64, steady_bars: usize, ramp_bars: usize) -> Vec<f64> {
        let mut beats = vec![0.5];
        for i in 0..(steady_bars + ramp_bars) * 4 {
            let progress = (i as f64 - (steady_bars * 4) as f64).max(0.0) / (ramp_bars * 4) as f64;
            let bpm = from + (to - from) * progress.min(1.0);
            let last = *beats.last().unwrap();
            beats.push(last + 60.0 / bpm);
        }
        beats
    }

    /// Where the analysis says beat `k` (from the first downbeat) falls.
    fn grid_time(analysis: &ClickAnalysis, seconds: f64) -> f64 {
        // The nearest beat of the segment holding `seconds`.
        let segment = analysis
            .segments
            .iter()
            .rev()
            .find(|segment| segment.start_seconds <= seconds + 0.2)
            .unwrap_or(&analysis.segments[0]);
        let beat = 60.0 / segment.bpm;
        let k = ((seconds - segment.start_seconds) / beat).round();
        segment.start_seconds + k * beat
    }

    #[test]
    fn a_ritardando_is_followed_bar_by_bar() {
        // 12 bars at 100, then down to 76 over 16 bars.
        let beats = ramp_beats(100.0, 76.0, 12, 16);
        let analysis = analyze_music_tempo(&drums_at(&beats), RATE, 4);
        assert!(analysis.segments.len() >= 3, "{analysis:?}");
        let first = &analysis.segments[0];
        assert!((first.bpm - 100.0).abs() < 1.5, "{analysis:?}");
        let last = analysis.segments.last().unwrap();
        assert!(last.bpm < 82.0, "{analysis:?}");
        // Every real beat stays on the analysed grid.
        for &beat in &beats[4..beats.len() - 4] {
            let off = (grid_time(&analysis, beat) - beat).abs();
            assert!(off < 0.07, "beat {beat} off by {off}: {analysis:?}");
        }
    }

    #[test]
    fn the_changes_become_tempo_points_inside_the_song_not_cuts() {
        use crate::proposal::{propose_tempo_markers, ExistingTiming, SongSpan};
        let beats = ramp_beats(100.0, 76.0, 12, 16);
        let analysis = analyze_music_tempo(&drums_at(&beats), RATE, 4);
        let span = SongSpan { start_seconds: 0.0, end_seconds: beats.last().unwrap() + 1.0 };
        let existing = ExistingTiming {
            bpm: 120.0,
            time_signature: "4/4".into(),
            tempo_markers: vec![],
            signature_markers: vec![],
        };
        let proposal = propose_tempo_markers(&analysis, span, &existing);
        // One tempo point per change, all in the song; the bar runs on
        // (no meter restarted at each change).
        assert_eq!(proposal.tempo_markers.len(), analysis.segments.len(), "{proposal:?}");
        // Only the song's own start (and its first downbeat after the
        // pickup): none where the tempo changes.
        let first_change = proposal.tempo_markers[1].start_seconds;
        assert!(
            proposal.signature_markers.iter().all(|m| m.start_seconds < first_change - 1.0),
            "{proposal:?}"
        );
        assert!(proposal
            .tempo_markers
            .iter()
            .all(|marker| marker.start_seconds >= span.start_seconds && marker.start_seconds < span.end_seconds));
    }

    /// Bars of the given meters at one tempo: kick on every downbeat, snare
    /// on the other beats, hats in eighths. Returns the audio and where each
    /// bar starts.
    fn drums_in_meters(bpm: f64, meters: &[usize]) -> (Vec<f32>, Vec<f64>) {
        let beat = 60.0 / bpm;
        let mut beats = Vec::new();
        let mut bar_starts = Vec::new();
        let mut downbeat = Vec::new();
        let mut at = 0.5;
        for &meter in meters {
            bar_starts.push(at);
            for b in 0..meter {
                beats.push(at);
                downbeat.push(b == 0);
                at += beat;
            }
        }
        let end = at + 1.5;
        let mut out = vec![0.0_f32; (end * f64::from(RATE)) as usize];
        let mut seed = 3_u32;
        let mut noise = move || {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            ((seed >> 16) as f32 / 32_768.0) - 1.0
        };
        let mut hit = |at: f64, kind: u8| {
            let begin = (at * f64::from(RATE)) as usize;
            for i in 0..(0.15 * f64::from(RATE)) as usize {
                let Some(sample) = out.get_mut(begin + i) else { break };
                let t = i as f64 / f64::from(RATE);
                *sample += match kind {
                    0 => (0.9 * (-t / 0.05).exp()
                        * (std::f64::consts::TAU * (50.0 + 80.0 * (-t / 0.02).exp()) * t).sin())
                        as f32,
                    1 => 0.45 * (-t / 0.04).exp() as f32 * noise(),
                    _ => 0.15 * (-t / 0.01).exp() as f32 * noise(),
                };
            }
        };
        for (index, &at) in beats.iter().enumerate() {
            hit(at, if downbeat[index] { 0 } else { 1 });
            hit(at, 2);
            hit(at + beat / 2.0, 2);
        }
        (out, bar_starts)
    }

    #[test]
    fn a_three_four_bridge_is_read_as_three_four() {
        let mut meters = vec![4; 12];
        meters.extend(vec![3; 10]);
        meters.extend(vec![4; 12]);
        let (audio, bars) = drums_in_meters(96.0, &meters);
        let analysis = analyze_music_tempo(&audio, RATE, 4);
        let threes: Vec<&TempoSegment> =
            analysis.segments.iter().filter(|s| s.beats_per_bar == 3).collect();
        assert_eq!(threes.len(), 1, "{analysis:?}");
        // The 3/4 starts on its first bar (give or take one bar).
        assert!((threes[0].start_seconds - bars[12]).abs() < 2.0 * 60.0 / 96.0 * 3.0 + 0.1, "{analysis:?}");
        assert!(analysis.segments.last().unwrap().beats_per_bar == 4, "{analysis:?}");
        assert!(analysis.segments.iter().all(|s| (s.bpm - 96.0).abs() < 1.0), "{analysis:?}");
    }

    #[test]
    fn a_two_four_bar_thrown_in_is_found() {
        let mut meters = vec![4; 14];
        meters.push(2);
        meters.extend(vec![4; 14]);
        let (audio, bars) = drums_in_meters(100.0, &meters);
        let analysis = analyze_music_tempo(&audio, RATE, 4);
        let twos: Vec<&TempoSegment> =
            analysis.segments.iter().filter(|s| s.beats_per_bar == 2).collect();
        assert_eq!(twos.len(), 1, "{analysis:?}");
        assert!((twos[0].start_seconds - bars[14]).abs() < 0.1, "{analysis:?}");
    }

    #[test]
    fn an_accelerando_is_followed_too() {
        let beats = ramp_beats(80.0, 104.0, 8, 16);
        let analysis = analyze_music_tempo(&drums_at(&beats), RATE, 4);
        assert!(analysis.segments.len() >= 3, "{analysis:?}");
        assert!(analysis.segments.last().unwrap().bpm > 98.0, "{analysis:?}");
    }

    #[test]
    fn a_loose_band_at_one_tempo_is_not_cut() {
        // 100 BPM, every hit up to ±12 ms early or late.
        let mut seed = 5_u32;
        let beats: Vec<f64> = (0..160)
            .map(|i| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                let jitter = ((seed >> 16) as f64 / 32_768.0 - 1.0) * 0.012;
                0.5 + i as f64 * 0.6 + jitter
            })
            .collect();
        let analysis = analyze_music_tempo(&drums_at(&beats), RATE, 4);
        assert_eq!(analysis.segments.len(), 1, "{analysis:?}");
        assert!((analysis.segments[0].bpm - 100.0).abs() < 0.6, "{analysis:?}");
    }

    fn kinds(analysis: &ClickAnalysis) -> Vec<ClickWarningKind> {
        analysis.warnings.iter().map(|w| w.kind).collect()
    }

    #[test]
    fn a_drum_loop_gives_its_tempo() {
        let analysis = analyze_music_tempo(&drum_loop(120.0, 24, 0.5), RATE, 4);
        assert_eq!(analysis.segments.len(), 1, "{analysis:?}");
        assert!(
            (analysis.segments[0].bpm - 120.0).abs() < 0.6,
            "{analysis:?}"
        );
        assert!(kinds(&analysis).contains(&ClickWarningKind::EstimatedWithoutClick));
        assert!(!analysis.downbeat_known);
    }

    #[test]
    fn a_fast_song_is_not_halved() {
        for bpm in [132.0, 150.0, 170.0] {
            let analysis = analyze_music_tempo(&drum_loop(bpm, 32, 0.3), RATE, 4);
            assert!(
                (analysis.segments[0].bpm - bpm).abs() < 0.8,
                "{bpm}: {analysis:?}"
            );
        }
    }

    #[test]
    fn a_slow_ballad_is_not_doubled() {
        let analysis = analyze_music_tempo(&drum_loop(72.0, 16, 0.0), RATE, 4);
        assert!(
            (analysis.segments[0].bpm - 72.0).abs() < 0.6,
            "{analysis:?}"
        );
    }

    #[test]
    fn beats_land_on_the_hits() {
        // Start 0.5 s in: the first downbeat must be on a beat of the loop,
        // within a frame or two.
        let analysis = analyze_music_tempo(&drum_loop(100.0, 24, 0.5), RATE, 4);
        let start = analysis.segments[0].start_seconds;
        let beat = 60.0 / 100.0;
        let offset = ((start - 0.5) / beat).rem_euclid(1.0) * beat;
        let distance = offset.min(beat - offset);
        assert!(distance < 0.025, "start {start}, off by {distance}");
    }

    #[test]
    fn the_kick_picks_beat_one() {
        let analysis = analyze_music_tempo(&drum_loop(120.0, 24, 0.5), RATE, 4);
        let start = analysis.segments[0].start_seconds;
        // Kicks are on beats 1 and 3: beat 1 is 0.5 + k * 2 s, beat 3 is
        // one second later. Either is a kick; a snare beat (2 or 4) is not.
        let beat = 0.5;
        let position = ((start - 0.5) / beat).round() as i64;
        assert_eq!(position.rem_euclid(2), 0, "start {start} is on a snare");
    }

    #[test]
    fn a_song_that_changes_tempo_gives_one_segment_per_tempo() {
        // 16 bars at 90, then 16 at 110 (stems of a song without a click).
        let first_length = (16.0 * 4.0 * 60.0 / 90.0 * f64::from(RATE)) as usize;
        let mut song = drum_loop(90.0, 16, 0.0);
        song.truncate(first_length);
        song.extend(drum_loop(110.0, 16, 0.0));
        let analysis = analyze_music_tempo(&song, RATE, 4);
        assert_eq!(analysis.segments.len(), 2, "{analysis:?}");
        assert!((analysis.segments[0].bpm - 90.0).abs() < 1.0, "{analysis:?}");
        assert!((analysis.segments[1].bpm - 110.0).abs() < 1.0, "{analysis:?}");
        let change = first_length as f64 / f64::from(RATE);
        assert!(
            (analysis.segments[1].start_seconds - change).abs() < 0.1,
            "{analysis:?}"
        );
    }

    #[test]
    fn a_steady_song_is_not_cut() {
        let analysis = analyze_music_tempo(&drum_loop(96.0, 48, 0.25), RATE, 4);
        assert_eq!(analysis.segments.len(), 1, "{analysis:?}");
    }

    #[test]
    fn silence_has_no_pulse() {
        let analysis = analyze_music_tempo(&vec![0.0; RATE as usize * 10], RATE, 4);
        assert!(analysis.segments.is_empty());
        assert!(kinds(&analysis).contains(&ClickWarningKind::NoClick));
    }
}

/// How strong the half-way points between beats are against the beats
/// themselves (broadband flux and low end): near 1, the "beats" are every
/// other real beat (half tempo).
fn offbeat_ratios(envelope: &Envelope, beats: &[usize]) -> (f64, f64) {
    let peak = |values: &[f64], frame: usize| {
        values[frame.saturating_sub(2)..(frame + 3).min(values.len())]
            .iter()
            .copied()
            .fold(0.0, f64::max)
    };
    let (mut on, mut off, mut on_low, mut off_low) = (0.0, 0.0, 0.0, 0.0);
    for pair in beats.windows(2) {
        let middle = (pair[0] + pair[1]) / 2;
        on += peak(&envelope.flux, pair[0]);
        off += peak(&envelope.flux, middle);
        on_low += peak(&envelope.low, pair[0]);
        off_low += peak(&envelope.low, middle);
    }
    (
        if on > 0.0 { off / on } else { 0.0 },
        if on_low > 0.0 { off_low / on_low } else { 0.0 },
    )
}

/// Debug: the tempo picked, and the off-beat ratios at it.
pub fn debug_offbeat(samples: &[f32], sample_rate: u32) -> Option<(f64, f64, f64)> {
    let (signal, rate) = decimate(samples, f64::from(sample_rate.max(1)));
    let envelope = onset_envelope(&signal, rate);
    let fps = rate / HOP as f64;
    let (period, _) = estimate_period(&envelope.flux, fps, TEMPO_SCORING)?;
    let beats = track_beats(&envelope.flux, period);
    let (flux, low) = offbeat_ratios(&envelope, &beats);
    Some((60.0 * fps / period, flux, low))
}
