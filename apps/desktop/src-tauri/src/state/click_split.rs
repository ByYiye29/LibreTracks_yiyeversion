//! «Panear (ClickL - SeqR)» del remote: para una interfaz de solo dos salidas,
//! el click, las guías y las pistas de click/guía salen por la salida 1 y el
//! resto de la secuencia, en mono, por la 2. Encenderlo guarda en los ajustes
//! cómo estaban las salidas y cada pista; apagarlo lo devuelve tal cual.
//!
//! Las pistas se cambian en un solo paso de deshacer. Una pista con salida
//! propia no pasa por sus carpetas, así que no hace falta tocarlas.

use libretracks_core::{guide_track::is_click_or_guide_track, ChannelMode, TrackKind};

use crate::audio::engine::AudioController;
use crate::infra::error::DesktopError;
use crate::infra::settings::{AppSettings, ClickSplitBackup, ClickSplitTrackBackup};

use super::{AudioChangeImpact, DesktopSession};

/// La salida 1 (izquierda): click, guías y pistas de click/guía.
pub(crate) const CLICK_SIDE: &str = "ext:0";
/// La salida 2 (derecha): la secuencia en mono y el pad.
pub(crate) const SEQUENCE_SIDE: &str = "ext:1";

impl DesktopSession {
    /// Enciende o apaga el paneo y devuelve los ajustes que hay que aplicar
    /// (el que llama los guarda y se los da al motor).
    pub fn set_click_sequence_split(
        &mut self,
        enabled: bool,
        settings: &AppSettings,
        audio: &AudioController,
    ) -> Result<AppSettings, DesktopError> {
        let mut next = settings.clone();
        let song = self.engine.song().cloned();
        match (enabled, settings.click_split.clone()) {
            (true, None) => {
                let mut backup = ClickSplitBackup {
                    metronome_output: settings.metronome_output.clone(),
                    voice_guide_output: settings.voice_guide_output.clone(),
                    pad_output: settings.pad_output.clone(),
                    tracks: Vec::new(),
                };
                if let Some(mut song) = song {
                    for track in song.tracks.iter_mut().filter(|t| t.kind == TrackKind::Audio) {
                        backup.tracks.push(ClickSplitTrackBackup {
                            track_id: track.id.clone(),
                            audio_to: track.audio_to.clone(),
                            channel_mode: track.channel_mode,
                        });
                        let side = if is_click_or_guide_track(track) { CLICK_SIDE } else { SEQUENCE_SIDE };
                        track.audio_to = side.to_string();
                        track.channel_mode = ChannelMode::Mono;
                    }
                    if !backup.tracks.is_empty() {
                        self.persist_song_update(song, audio, AudioChangeImpact::StructureRebuild, true)?;
                    }
                }
                next.metronome_output = CLICK_SIDE.to_string();
                next.voice_guide_output = CLICK_SIDE.to_string();
                next.pad_output = SEQUENCE_SIDE.to_string();
                next.click_split = Some(backup);
            }
            (false, Some(backup)) => {
                if let Some(mut song) = song {
                    let mut changed = false;
                    for saved in &backup.tracks {
                        if let Some(track) = song.tracks.iter_mut().find(|t| t.id == saved.track_id) {
                            if track.audio_to != saved.audio_to || track.channel_mode != saved.channel_mode {
                                track.audio_to = saved.audio_to.clone();
                                track.channel_mode = saved.channel_mode;
                                changed = true;
                            }
                        }
                    }
                    if changed {
                        self.persist_song_update(song, audio, AudioChangeImpact::StructureRebuild, true)?;
                    }
                }
                next.metronome_output = backup.metronome_output;
                next.voice_guide_output = backup.voice_guide_output;
                next.pad_output = backup.pad_output;
                next.click_split = None;
            }
            _ => {}
        }
        Ok(next)
    }
}
