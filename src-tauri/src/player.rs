use rodio::cpal::traits::{DeviceTrait, HostTrait};
use rodio::decoder::Mp4Type;
use rodio::source::SeekError;
use rodio::{Decoder, OutputStream, Sink, Source};
use rodio::decoder::symphonia::SeekError as RodioSymphoniaSeekError;
use symphonia::core::audio::{AudioBufferRef, SampleBuffer, SignalSpec};
use symphonia::core::codecs::{Decoder as SymphoniaCodecDecoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo, SeekedTo};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::{self, Time};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::BufReader;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{channel, sync_channel, Receiver, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use crate::logger;
use crate::network_stream::NetworkAudioSource;

#[derive(Clone, Debug)]
pub struct GlitchReport {
    pub sample_pos: u64,
    pub channel: u16,
    pub prev_val: i16,
    pub curr_val: i16,
    pub delta: i32,
    pub time_secs: f64,
}

#[derive(Clone, Debug)]
pub struct SmoothSourceHandle {
    target_gain_fp: Arc<AtomicU32>, // 0 to 1_000_000 (1_000_000 = 1.0)
    gain_step_fp: Arc<AtomicU32>,   // step per audio frame
    is_silent: Arc<AtomicBool>,
    snap_gain_to_target: Arc<AtomicBool>,
    sample_rate: u32,
}

impl SmoothSourceHandle {
    pub fn new(sample_rate: u32) -> Self {
        Self {
            target_gain_fp: Arc::new(AtomicU32::new(0)),
            gain_step_fp: Arc::new(AtomicU32::new(10_000)),
            is_silent: Arc::new(AtomicBool::new(true)),
            snap_gain_to_target: Arc::new(AtomicBool::new(false)),
            sample_rate: sample_rate.max(8000),
        }
    }

    pub fn fade_to(&self, target_volume: f32, duration_ms: u64) {
        let target_fp = ((target_volume.clamp(0.0, 1.0) * 1_000_000.0) as u32).min(1_000_000);
        let dur_ms = duration_ms.max(4);
        let frames = ((self.sample_rate as f64) * (dur_ms as f64 / 1000.0)).max(32.0) as u32;
        let step = (1_000_000 / frames).max(1);

        self.snap_gain_to_target.store(false, Ordering::Release);
        self.gain_step_fp.store(step, Ordering::Release);
        self.target_gain_fp.store(target_fp, Ordering::Release);
        if target_fp > 0 {
            self.is_silent.store(false, Ordering::Release);
        }
    }

    /// Set the source gain immediately for a new track, without a fade-in.
    pub fn set_gain_immediately(&self, target_volume: f32) {
        let target_fp = ((target_volume.clamp(0.0, 1.0) * 1_000_000.0) as u32).min(1_000_000);
        self.gain_step_fp.store(1_000_000, Ordering::Relaxed);
        self.target_gain_fp.store(target_fp, Ordering::Relaxed);
        self.snap_gain_to_target.store(true, Ordering::Release);
        self.is_silent.store(target_fp == 0, Ordering::Release);
    }

    pub fn is_silent(&self) -> bool {
        self.is_silent.load(Ordering::Acquire)
    }

    pub fn wait_until_silent(&self, max_wait: Duration) {
        let start = Instant::now();
        while !self.is_silent() && start.elapsed() < max_wait {
            std::thread::sleep(Duration::from_millis(2));
        }
    }
}

pub struct SmoothAudioSource<I> {
    inner: I,
    channels: u16,
    curr_channel: usize,
    current_gain_fp: u32,
    handle: SmoothSourceHandle,
    prev_samples: [i16; 8],
    samples_yielded: u64,
    glitch_tx: SyncSender<GlitchReport>,
}

impl<I> SmoothAudioSource<I>
where
    I: Source<Item = i16>,
{
    pub fn new(inner: I, glitch_tx: SyncSender<GlitchReport>) -> (Self, SmoothSourceHandle) {
        let channels = inner.channels().max(1);
        let sample_rate = inner.sample_rate();
        let handle = SmoothSourceHandle::new(sample_rate);
        let source = Self {
            inner,
            channels,
            curr_channel: 0,
            current_gain_fp: 0, // starts at exact zero
            handle: handle.clone(),
            prev_samples: [0; 8],
            samples_yielded: 0,
            glitch_tx,
        };
        (source, handle)
    }
}

impl<I> Iterator for SmoothAudioSource<I>
where
    I: Source<Item = i16>,
{
    type Item = i16;

    #[inline]
    fn next(&mut self) -> Option<i16> {
        let raw = match self.inner.next() {
            Some(s) => s,
            None => {
                self.handle.is_silent.store(true, Ordering::Release);
                return None;
            }
        };

        let ch = self.curr_channel;
        self.curr_channel += 1;
        if self.curr_channel >= self.channels as usize {
            self.curr_channel = 0;
            // On audio frame boundary, either snap to a new track's target gain
            // or smoothly advance for fades such as pause and manual switch-out.
            let snap_to_target = self.handle.snap_gain_to_target.swap(false, Ordering::AcqRel);
            let target = self.handle.target_gain_fp.load(Ordering::Relaxed);
            let step = self.handle.gain_step_fp.load(Ordering::Relaxed);

            if snap_to_target {
                self.current_gain_fp = target;
            } else if self.current_gain_fp < target {
                self.current_gain_fp = (self.current_gain_fp + step).min(target);
            } else if self.current_gain_fp > target {
                if self.current_gain_fp <= step {
                    self.current_gain_fp = 0;
                } else {
                    self.current_gain_fp -= step;
                }
            }

            if self.current_gain_fp == 0 && target == 0 {
                self.handle.is_silent.store(true, Ordering::Release);
            }
        }

        self.samples_yielded += 1;

        let gain = (self.current_gain_fp as f32) / 1_000_000.0;
        let sample = (raw as f32 * gain) as i16;

        // Real-time step discontinuity (pop/click) detection
        let prev = self.prev_samples[ch % 8];
        let delta = (sample as i32 - prev as i32).abs();
        self.prev_samples[ch % 8] = sample;

        // In bandlimited audio (<20kHz), delta > 14000 (~43% full-scale) indicates a digital pop
        if self.samples_yielded > 512 && delta > 14000 {
            let _ = self.glitch_tx.try_send(GlitchReport {
                sample_pos: self.samples_yielded,
                channel: ch as u16,
                prev_val: prev,
                curr_val: sample,
                delta,
                time_secs: if self.handle.sample_rate > 0 && self.channels > 0 {
                    (self.samples_yielded as f64) / ((self.handle.sample_rate as f64) * (self.channels as f64))
                } else {
                    0.0
                },
            });
        }

        Some(sample)
    }

    #[inline]
    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl<I> Source for SmoothAudioSource<I>
where
    I: Source<Item = i16>,
{
    #[inline]
    fn current_frame_len(&self) -> Option<usize> {
        self.inner.current_frame_len()
    }

    #[inline]
    fn channels(&self) -> u16 {
        self.channels
    }

    #[inline]
    fn sample_rate(&self) -> u32 {
        self.handle.sample_rate
    }

    #[inline]
    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    #[inline]
    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        self.current_gain_fp = 0;
        self.prev_samples = [0; 8];
        self.inner.try_seek(pos)
    }
}

#[derive(Clone, Debug)]
pub enum PlaybackSource { LocalFile(String), NetworkStream(String) }

pub enum PlayerCmd {
    Play { source: PlaybackSource,
        offset_secs: f64,
        volume: f32,
        duration_hint: Option<f64>,
        repeat_one: Option<bool>,
        fade_out_previous: bool,
    },
    Pause,
    Resume,
    Stop {
        fade_out: bool,
    },
    Seek {
        position_secs: f64,
    },
    ScrubHold,
    ScrubCancel,
    SetVolume {
        volume: f32,
    },
    SetRepeatOne {
        repeat_one: bool,
    },
    SetFadeConfig {
        mode: String,
        duration_secs: f64,
    },
    SetOutputDevice {
        device_id: String,
    },
}

#[derive(Clone, Serialize, Deserialize)]
pub struct NativePlayerState {
    pub is_playing: bool,
    pub is_paused: bool,
    pub position: f64,
    pub duration: f64,
    pub volume: f32,
    pub repeat_one: bool,
    pub track_ended: bool,
    pub loop_repeated: bool,
    pub current_path: Option<String>,
}

impl Default for NativePlayerState {
    fn default() -> Self {
        Self {
            is_playing: false,
            is_paused: false,
            position: 0.0,
            duration: 0.0,
            volume: 1.0,
            repeat_one: false,
            track_ended: false,
            loop_repeated: false,
            current_path: None,
        }
    }
}

pub struct NativePlayer {
    sender: Mutex<Sender<PlayerCmd>>,
    state: Arc<Mutex<NativePlayerState>>,
    app_handle: Arc<Mutex<Option<AppHandle>>>,
}

impl NativePlayer {
    pub fn new() -> Self {
        let (tx, rx) = channel::<PlayerCmd>();
        let state = Arc::new(Mutex::new(NativePlayerState::default()));
        let app_handle = Arc::new(Mutex::new(None));

        let thread_state = Arc::clone(&state);
        let thread_app = Arc::clone(&app_handle);

        std::thread::Builder::new()
            .name("arachnid-native-audio".into())
            .spawn(move || {
                run_player_thread(rx, thread_state, thread_app);
            })
            .expect("Failed to spawn native audio thread");

        Self {
            sender: Mutex::new(tx),
            state,
            app_handle,
        }
    }

    pub fn set_app_handle(&self, app: AppHandle) {
        if let Ok(mut handle) = self.app_handle.lock() {
            *handle = Some(app);
        }
    }

    pub fn play(
        &self,
        path: String,
        offset_secs: f64,
        volume: f32,
        duration_hint: Option<f64>,
        repeat_one: Option<bool>,
        fade_out_previous: bool,
    ) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender
            .send(PlayerCmd::Play {
                source: PlaybackSource::LocalFile(path),
                offset_secs,
                volume,
                duration_hint,
                repeat_one,
                fade_out_previous,
            })
            .map_err(|e| e.to_string())
    }

    pub fn play_stream(&self, url: String, volume: f32, fade_out_previous: bool) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|error| error.to_string())?;
        sender.send(PlayerCmd::Play {
            source: PlaybackSource::NetworkStream(url), offset_secs: 0.0, volume,
            duration_hint: None, repeat_one: Some(false), fade_out_previous,
        }).map_err(|error| error.to_string())
    }

    pub fn pause(&self) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender.send(PlayerCmd::Pause).map_err(|e| e.to_string())
    }

    pub fn resume(&self) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender.send(PlayerCmd::Resume).map_err(|e| e.to_string())
    }

    pub fn stop(&self, fade_out: bool) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender.send(PlayerCmd::Stop { fade_out }).map_err(|e| e.to_string())
    }

    pub fn seek(&self, position_secs: f64) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender
            .send(PlayerCmd::Seek { position_secs })
            .map_err(|e| e.to_string())
    }

    pub fn scrub_hold(&self) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender
            .send(PlayerCmd::ScrubHold)
            .map_err(|e| e.to_string())
    }

    pub fn scrub_cancel(&self) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender
            .send(PlayerCmd::ScrubCancel)
            .map_err(|e| e.to_string())
    }

    pub fn set_volume(&self, volume: f32) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender
            .send(PlayerCmd::SetVolume { volume })
            .map_err(|e| e.to_string())
    }

    pub fn set_repeat_one(&self, repeat_one: bool) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender
            .send(PlayerCmd::SetRepeatOne { repeat_one })
            .map_err(|e| e.to_string())
    }

    pub fn set_fade_config(&self, mode: String, duration_secs: f64) -> Result<(), String> {
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender
            .send(PlayerCmd::SetFadeConfig {
                mode,
                duration_secs,
            })
            .map_err(|e| e.to_string())
    }

    pub fn set_output_device(&self, device_id: String) -> Result<(), String> {
        if device_id != "default" {
            resolve_output_device(&device_id)?;
        }
        let sender = self.sender.lock().map_err(|e| e.to_string())?;
        sender.send(PlayerCmd::SetOutputDevice { device_id }).map_err(|e| e.to_string())
    }

    pub fn get_state(&self) -> NativePlayerState {
        let mut s = self.state.lock().unwrap();
        let ended = s.track_ended;
        let looped = s.loop_repeated;
        s.track_ended = false;
        s.loop_repeated = false;

        let mut res = s.clone();
        res.track_ended = ended;
        res.loop_repeated = looped;
        res
    }
}

fn open_track_decoder(file: File, path: &str) -> Result<TrackDecoder, String> {
    match Path::new(path).extension().and_then(|extension| extension.to_str()) {
        Some(extension) if extension.eq_ignore_ascii_case("m4a") => {
            M4aSymphoniaDecoder::new(file).map(TrackDecoder::M4a)
        }
        Some(extension) if extension.eq_ignore_ascii_case("mp4") => {
            Decoder::new_mp4(BufReader::new(file), Mp4Type::Mp4)
                .map(TrackDecoder::Rodio)
                .map_err(|error| error.to_string())
        }
        Some(extension) if extension.eq_ignore_ascii_case("aac") => {
            Decoder::new_aac(BufReader::new(file))
                .map(TrackDecoder::Rodio)
                .map_err(|error| error.to_string())
        }
        _ => Decoder::new(BufReader::new(file))
            .map(TrackDecoder::Rodio)
            .map_err(|error| error.to_string()),
    }
}

struct M4aSymphoniaDecoder {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn SymphoniaCodecDecoder>,
    track_id: u32,
    total_duration: Option<Time>,
    buffer: SampleBuffer<i16>,
    spec: SignalSpec,
    current_frame_offset: usize,
}

impl M4aSymphoniaDecoder {
    fn new(file: File) -> Result<Self, String> {
        let trace = std::env::var_os("ARACHNID_TRACE_M4A_DECODER").is_some();
        let diagnostic_started = Instant::now();
        let stage = |name: &str, started: Instant, result: &str| {
            if trace {
                logger::log(
                    "INFO",
                    "M4A_DECODER_DIAGNOSTIC",
                    &format!("{name}: {result} after {:.1}ms", started.elapsed().as_secs_f64() * 1000.0),
                );
            }
        };

        let mut hint = Hint::new();
        hint.with_extension("m4a");
        // Pass File directly: unlike Rodio 0.20's generic Read+Seek adapter, File reports its
        // byte length to Symphonia. The diagnostic run showed this path completes immediately.
        let source = MediaSourceStream::new(Box::new(file), Default::default());

        let started = Instant::now();
        if trace {
            logger::log("INFO", "M4A_DECODER_DIAGNOSTIC", "probe container and metadata: begin");
        }
        let probed = symphonia::default::get_probe().format(
            &hint,
            source,
            &FormatOptions {
                enable_gapless: true,
                ..Default::default()
            },
            &MetadataOptions::default(),
        );
        stage(
            "probe container and metadata",
            started,
            if probed.is_ok() { "completed" } else { "failed" },
        );
        let mut format = probed.map_err(|error| error.to_string())?.format;

        let started = Instant::now();
        if trace {
            logger::log("INFO", "M4A_DECODER_DIAGNOSTIC", "select audio track: begin");
        }
        let default_track = format
            .default_track()
            .ok_or_else(|| "M4A has no default track".to_string())?;
        let total_duration = default_track
            .codec_params
            .time_base
            .zip(default_track.codec_params.n_frames)
            .map(|(time_base, frames)| time_base.calc_time(frames));
        let (track_id, codec_params) = format
            .tracks()
            .iter()
            .find(|track| track.codec_params.codec != CODEC_TYPE_NULL)
            .map(|track| (track.id, track.codec_params.clone()))
            .ok_or_else(|| "M4A has no supported audio track".to_string())?;
        stage("select audio track", started, "completed");

        let started = Instant::now();
        if trace {
            logger::log("INFO", "M4A_DECODER_DIAGNOSTIC", "create codec decoder: begin");
        }
        let decoder = symphonia::default::get_codecs()
            .make(&codec_params, &DecoderOptions::default());
        stage(
            "create codec decoder",
            started,
            if decoder.is_ok() { "completed" } else { "failed" },
        );
        let mut decoder = decoder.map_err(|error| error.to_string())?;

        let started = Instant::now();
        if trace {
            logger::log("INFO", "M4A_DECODER_DIAGNOSTIC", "read first audio packet: begin");
        }
        let mut packet = loop {
            match format.next_packet() {
                Ok(packet) if packet.track_id() == track_id => break packet,
                Ok(_) => continue,
                Err(error) => {
                    stage("read first audio packet", started, "failed");
                    return Err(error.to_string());
                }
            }
        };
        stage("read first audio packet", started, "completed");

        let started = Instant::now();
        if trace {
            logger::log("INFO", "M4A_DECODER_DIAGNOSTIC", "decode first audio packet: begin");
        }
        let mut decode_errors = 0;
        let decoded = loop {
            match decoder.decode(&packet) {
                Ok(decoded) => break decoded,
                Err(SymphoniaError::DecodeError(_)) if decode_errors < 3 => {
                    decode_errors += 1;
                    packet = loop {
                        match format.next_packet() {
                            Ok(packet) if packet.track_id() == track_id => break packet,
                            Ok(_) => continue,
                            Err(error) => {
                                stage("decode first audio packet", started, "failed reading retry packet");
                                return Err(error.to_string());
                            }
                        }
                    };
                }
                Err(error) => {
                    stage("decode first audio packet", started, "failed");
                    return Err(error.to_string());
                }
            }
        };
        stage("decode first audio packet", started, "completed");

        let spec = decoded.spec().to_owned();
        let buffer = Self::get_buffer(decoded, &spec);
        if trace {
            logger::log(
                "INFO",
                "M4A_DECODER_DIAGNOSTIC",
                &format!(
                    "direct File-backed decoder initialized in {:.1}ms",
                    diagnostic_started.elapsed().as_secs_f64() * 1000.0
                ),
            );
        }

        Ok(Self {
            format,
            decoder,
            track_id,
            total_duration,
            buffer,
            spec,
            current_frame_offset: 0,
        })
    }

    fn get_buffer(decoded: AudioBufferRef<'_>, spec: &SignalSpec) -> SampleBuffer<i16> {
        let duration = units::Duration::from(decoded.capacity() as u64);
        let mut buffer = SampleBuffer::<i16>::new(duration, *spec);
        buffer.copy_interleaved_ref(decoded);
        buffer
    }

    fn decode_next_packet(&mut self) -> Option<(SignalSpec, SampleBuffer<i16>)> {
        let mut decode_errors = 0;
        loop {
            let packet = self.format.next_packet().ok()?;
            if packet.track_id() != self.track_id {
                continue;
            }
            match self.decoder.decode(&packet) {
                Ok(decoded) => {
                    let spec = decoded.spec().to_owned();
                    let buffer = Self::get_buffer(decoded, &spec);
                    return Some((spec, buffer));
                }
                Err(SymphoniaError::DecodeError(_)) if decode_errors < 3 => {
                    decode_errors += 1;
                }
                Err(_) => return None,
            }
        }
    }

    fn refine_position(&mut self, seeked: SeekedTo) -> Result<(), RodioSymphoniaSeekError> {
        let mut samples_to_pass = seeked.required_ts - seeked.actual_ts;
        let packet = loop {
            let candidate = self
                .format
                .next_packet()
                .map_err(RodioSymphoniaSeekError::Refining)?;
            if candidate.track_id() != self.track_id {
                continue;
            }
            if candidate.dur() > samples_to_pass {
                break candidate;
            }
            samples_to_pass -= candidate.dur();
        };

        let mut decoded = self.decoder.decode(&packet).map(|decoded| {
            let spec = decoded.spec().to_owned();
            let buffer = Self::get_buffer(decoded, &spec);
            (spec, buffer)
        });
        for _ in 0..3 {
            if decoded.is_err() {
                let packet = loop {
                    let candidate = self
                        .format
                        .next_packet()
                        .map_err(RodioSymphoniaSeekError::Retrying)?;
                    if candidate.track_id() == self.track_id {
                        break candidate;
                    }
                };
                decoded = self.decoder.decode(&packet).map(|decoded| {
                    let spec = decoded.spec().to_owned();
                    let buffer = Self::get_buffer(decoded, &spec);
                    (spec, buffer)
                });
            }
        }
        let (spec, buffer) = decoded.map_err(RodioSymphoniaSeekError::Decoding)?;
        self.spec = spec;
        self.buffer = buffer;
        self.current_frame_offset = samples_to_pass as usize * self.spec.channels.count();
        Ok(())
    }
}

impl Iterator for M4aSymphoniaDecoder {
    type Item = i16;

    fn next(&mut self) -> Option<Self::Item> {
        if self.current_frame_offset >= self.buffer.samples().len() {
            let (spec, buffer) = self.decode_next_packet()?;
            self.spec = spec;
            self.buffer = buffer;
            self.current_frame_offset = 0;
        }

        let sample = *self.buffer.samples().get(self.current_frame_offset)?;
        self.current_frame_offset += 1;
        Some(sample)
    }
}

impl Source for M4aSymphoniaDecoder {
    fn current_frame_len(&self) -> Option<usize> {
        Some(self.buffer.samples().len())
    }

    fn channels(&self) -> u16 {
        self.spec.channels.count() as u16
    }

    fn sample_rate(&self) -> u32 {
        self.spec.rate
    }

    fn total_duration(&self) -> Option<Duration> {
        self.total_duration.map(|Time { seconds, frac }| {
            Duration::new(seconds, (frac * 1_000_000_000.0) as u32)
        })
    }

    fn try_seek(&mut self, position: Duration) -> Result<(), SeekError> {
        let seek_beyond_end = self
            .total_duration()
            .is_some_and(|duration| duration.saturating_sub(position).as_millis() < 1);
        let time = if seek_beyond_end {
            let mut time = self.total_duration.expect("checked Some above");
            time.frac -= 0.0001;
            if time.frac < 0.0 {
                time.seconds = time.seconds.saturating_sub(1);
                time.frac += 1.0;
            }
            time
        } else {
            position.as_secs_f64().into()
        };
        let channel_offset = self.current_frame_offset % self.channels().max(1) as usize;
        let seeked = self
            .format
            .seek(
                SeekMode::Accurate,
                SeekTo::Time {
                    time,
                    track_id: Some(self.track_id),
                },
            )
            .map_err(|error| SeekError::SymphoniaDecoder(RodioSymphoniaSeekError::BaseSeek(error)))?;
        self.decoder.reset();
        self.refine_position(seeked)
            .map_err(SeekError::SymphoniaDecoder)?;
        self.current_frame_offset += channel_offset;
        Ok(())
    }
}

enum TrackDecoder {
    Rodio(Decoder<BufReader<File>>),
    M4a(M4aSymphoniaDecoder),
    Stream(NetworkAudioSource),
}

impl Iterator for TrackDecoder {
    type Item = i16;

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            Self::Rodio(decoder) => decoder.next(),
            Self::M4a(decoder) => decoder.next(),
            Self::Stream(decoder) => decoder.next(),
        }
    }
}

impl Source for TrackDecoder {
    fn current_frame_len(&self) -> Option<usize> {
        match self {
            Self::Rodio(decoder) => decoder.current_frame_len(),
            Self::M4a(decoder) => decoder.current_frame_len(),
            Self::Stream(decoder) => decoder.current_frame_len(),
        }
    }

    fn channels(&self) -> u16 {
        match self {
            Self::Rodio(decoder) => decoder.channels(),
            Self::M4a(decoder) => decoder.channels(),
            Self::Stream(decoder) => decoder.channels(),
        }
    }

    fn sample_rate(&self) -> u32 {
        match self {
            Self::Rodio(decoder) => decoder.sample_rate(),
            Self::M4a(decoder) => decoder.sample_rate(),
            Self::Stream(decoder) => decoder.sample_rate(),
        }
    }

    fn total_duration(&self) -> Option<Duration> {
        match self {
            Self::Rodio(decoder) => decoder.total_duration(),
            Self::M4a(decoder) => decoder.total_duration(),
            Self::Stream(decoder) => decoder.total_duration(),
        }
    }

    fn try_seek(&mut self, position: Duration) -> Result<(), SeekError> {
        match self {
            Self::Rodio(decoder) => decoder.try_seek(position),
            Self::M4a(decoder) => decoder.try_seek(position),
            Self::Stream(decoder) => decoder.try_seek(position),
        }
    }
}

struct DecoderOpenResult {
    request_id: u64,
    source: PlaybackSource,
    offset_secs: f64,
    result: Result<TrackDecoder, String>,
    elapsed: Duration,
}

fn emit_audio_error(app_handle: &Arc<Mutex<Option<AppHandle>>>, message: String) {
    if let Ok(guard) = app_handle.lock() {
        if let Some(app) = guard.as_ref() {
            let _ = app.emit("audio://error", message);
        }
    }
}

fn append_smooth_source<S: Source<Item = i16> + Send + 'static>(
    sink: &Sink,
    src: S,
    glitch_tx: SyncSender<GlitchReport>,
) -> SmoothSourceHandle {
    let (smooth_src, handle) = SmoothAudioSource::new(src, glitch_tx);
    sink.append(smooth_src);
    handle
}

fn restore_current_track_on_sink(
    stream_handle: &rodio::OutputStreamHandle,
    sink: &mut Sink,
    current_path: Option<&str>,
    current_stream_url: Option<&str>,
    app_handle: &Arc<Mutex<Option<AppHandle>>>,
    position_secs: f64,
    should_play: bool,
    volume: f32,
    glitch_tx: &SyncSender<GlitchReport>,
) -> Result<Option<SmoothSourceHandle>, String> {
    sink.stop();
    *sink = Sink::try_new(stream_handle).map_err(|error| error.to_string())?;
    let (mut decoder, position) = if let Some(url) = current_stream_url {
        let app = app_handle.lock().map_err(|error| error.to_string())?.clone()
            .ok_or_else(|| "Application handle is unavailable for stream playback".to_string())?;
        (TrackDecoder::Stream(NetworkAudioSource::open(url.to_string(), app)?), 0.0)
    } else if let Some(path) = current_path {
        let file = File::open(path).map_err(|error| error.to_string())?;
        (open_track_decoder(file, path).map_err(|error| error.to_string())?, position_secs.max(0.0))
    } else { return Ok(None); };
    let handle = if position > 0.03 {
        let target = Duration::from_secs_f64(position);
        if decoder.try_seek(target).is_err() {
            let skipped = decoder.skip_duration(target);
            append_smooth_source(sink, skipped, glitch_tx.clone())
        } else {
            append_smooth_source(sink, decoder, glitch_tx.clone())
        }
    } else {
        append_smooth_source(sink, decoder, glitch_tx.clone())
    };

    if should_play {
        handle.fade_to(volume, 30);
        sink.play();
    } else {
        sink.pause();
    }
    Ok(Some(handle))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

fn output_device_entries() -> Result<Vec<(OutputDeviceInfo, rodio::cpal::Device)>, String> {
    let host = rodio::cpal::default_host();
    let default_name = host.default_output_device().and_then(|device| device.name().ok());
    let devices = host.output_devices().map_err(|error| error.to_string())?;
    let mut occurrences = HashMap::<String, usize>::new();
    let mut entries = Vec::new();

    for device in devices {
        let name = device.name().unwrap_or_else(|_| "Unknown output device".to_string());
        let occurrence = occurrences.entry(name.clone()).or_default();
        let id = format!("device:{}:{}", name, *occurrence);
        let is_default = *occurrence == 0 && default_name.as_deref() == Some(name.as_str());
        *occurrence += 1;
        entries.push((OutputDeviceInfo { id, name, is_default }, device));
    }

    Ok(entries)
}

pub fn list_output_devices() -> Result<Vec<OutputDeviceInfo>, String> {
    Ok(output_device_entries()?
        .into_iter()
        .map(|(info, _)| info)
        .collect())
}

fn system_default_device_if_selected(device_id: &str) -> Option<rodio::cpal::Device> {
    if device_id == "default" {
        rodio::cpal::default_host().default_output_device()
    } else {
        None
    }
}

fn resolve_output_device(device_id: &str) -> Result<(rodio::cpal::Device, String), String> {
    if device_id == "default" {
        let device = rodio::cpal::default_host()
            .default_output_device()
            .ok_or_else(|| "No system default output device is available".to_string())?;
        let name = device.name().unwrap_or_else(|_| "Default output device".to_string());
        return Ok((device, name));
    }

    output_device_entries()?
        .into_iter()
        .find(|(info, _)| info.id == device_id)
        .map(|(info, device)| (device, info.name))
        .ok_or_else(|| "The selected output device is no longer available".to_string())
}

fn open_output_stream(device_id: &str) -> Result<(OutputStream, rodio::OutputStreamHandle, Option<String>), String> {
    if device_id == "default" {
        let (stream, handle) = OutputStream::try_default().map_err(|error| error.to_string())?;
        let name = log_default_output_device("opened system default output stream");
        return Ok((stream, handle, name));
    }

    let (device, name) = resolve_output_device(device_id)?;
    let (stream, handle) = OutputStream::try_from_device(&device).map_err(|error| error.to_string())?;
    logger::log("INFO", "AUDIO_DEVICE", &format!("Opened selected output device: {:?}", name));
    Ok((stream, handle, Some(name)))
}

fn log_default_output_device(context: &str) -> Option<String> {
    let device = rodio::cpal::default_host().default_output_device();
    let Some(device) = device else {
        logger::log("WARN", "AUDIO_DEVICE", &format!("{}: no default output device", context));
        return None;
    };

    let name = device.name().unwrap_or_else(|e| format!("<name unavailable: {}>", e));
    match device.default_output_config() {
        Ok(config) => logger::log(
            "INFO",
            "AUDIO_DEVICE",
            &format!(
                "{}: name={:?}, sample_rate={}Hz, channels={}, sample_format={:?}, buffer_size={:?}",
                context,
                name,
                config.sample_rate().0,
                config.channels(),
                config.sample_format(),
                config.buffer_size(),
            ),
        ),
        Err(e) => logger::log(
            "WARN",
            "AUDIO_DEVICE",
            &format!("{}: name={:?}, output config unavailable: {}", context, name, e),
        ),
    }

    Some(name)
}

fn run_player_thread(
    rx: Receiver<PlayerCmd>,
    shared_state: Arc<Mutex<NativePlayerState>>,
    app_handle: Arc<Mutex<Option<AppHandle>>>,
) {
    // Elevate audio thread priority to Real-Time / Pro Audio on Windows to eliminate buffer underruns
    #[cfg(target_os = "windows")]
    unsafe {
        extern "system" {
            fn GetCurrentThread() -> *mut std::ffi::c_void;
            fn SetThreadPriority(hThread: *mut std::ffi::c_void, nPriority: i32) -> i32;
            fn LoadLibraryA(lpLibFileName: *const u8) -> *mut std::ffi::c_void;
            fn GetProcAddress(hModule: *mut std::ffi::c_void, lpProcName: *const u8) -> *mut std::ffi::c_void;
        }

        let _ = SetThreadPriority(GetCurrentThread(), 15); // THREAD_PRIORITY_TIME_CRITICAL

        let avrt = LoadLibraryA(b"avrt.dll\0".as_ptr());
        if !avrt.is_null() {
            let func = GetProcAddress(avrt, b"AvSetMmThreadCharacteristicsW\0".as_ptr());
            if !func.is_null() {
                type AvSetMmThreadCharacteristicsWFn = unsafe extern "system" fn(*const u16, *mut u32) -> *mut std::ffi::c_void;
                let av_set: AvSetMmThreadCharacteristicsWFn = std::mem::transmute(func);
                let task_name: Vec<u16> = "Pro Audio\0".encode_utf16().collect();
                let mut task_index = 0u32;
                let _ = av_set(task_name.as_ptr(), &mut task_index);
            }
        }
    }

    let output_result = OutputStream::try_default();
    let (mut _stream, mut stream_handle) = match output_result {
        Ok(s) => s,
        Err(e) => {
            eprintln!("NativePlayer: Failed to open default audio output: {:?}", e);
            logger::log("ERROR", "AUDIO_DEVICE", &format!("Failed to open default output stream: {:?}", e));
            return;
        }
    };

    let mut current_device_name = log_default_output_device("initial output stream");
    let mut selected_output_device_id = "default".to_string();
    let mut last_device_check = Instant::now();

    let mut sink = match Sink::try_new(&stream_handle) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("NativePlayer: Failed to create Sink: {:?}", e);
            logger::log("ERROR", "AUDIO_DEVICE", &format!("Failed to create initial sink: {:?}", e));
            return;
        }
    };

    let mut current_path: Option<String> = None;
    let mut current_stream_url: Option<String> = None;
    let mut is_playing = false;
    let mut is_paused = false;
    let mut is_scrub_holding = false;
    let mut repeat_one = false;
    let mut current_duration = 0.0;
    let mut play_start_pos = 0.0;
    let mut play_start_instant = Instant::now();
    let mut user_target_volume = 1.0f32;
    let mut current_volume = 1.0f32;
    let mut last_emit_instant = Instant::now();
    let mut diagnostic_time_updates = 0u64;
    let mut diagnostic_glitch_reports_drained = 0u64;
    let mut last_diagnostic_log = Instant::now();
    let mut preloaded_next_loop = false;
    let mut active_volume_fade: Option<(Instant, f32, f32, Duration)> = None;

    // Audio callbacks never block on diagnostics and cannot grow an unbounded queue.
    let (glitch_tx, glitch_rx) = sync_channel::<GlitchReport>(1024);
    let mut glitch_window_start = Instant::now();
    let mut glitch_count = 0u64;
    let mut glitch_max_delta = 0i32;
    let mut first_glitch: Option<GlitchReport> = None;
    let mut last_glitch: Option<GlitchReport> = None;
    let mut current_handle: Option<SmoothSourceHandle> = None;
    let mut preloaded_handle: Option<SmoothSourceHandle> = None;

    let mut fade_mode = "track_change_and_pause".to_string();
    let mut fade_duration = 2.0f64;
    let (decoder_open_tx, decoder_open_rx) = channel::<DecoderOpenResult>();
    let mut decoder_generation = 0u64;
    let mut decoder_open_pending = false;

    loop {
        // Fast default audio device check (75ms polling + called on Play / Resume)
        // Detects headphone connection/disconnection almost instantly and seamlessly migrates the stream
        if selected_output_device_id == "default" && last_device_check.elapsed().as_millis() >= 75 {
            last_device_check = Instant::now();
            if let Some(dev) = rodio::cpal::default_host().default_output_device() {
                if let Ok(name) = dev.name() {
                    if current_device_name.as_deref() != Some(&name) {
                        logger::log(
                            "INFO",
                            "AUDIO_DEVICE",
                            &format!(
                                "Default output changed: {:?} -> {:?}; rebuilding stream",
                                current_device_name.as_deref().unwrap_or("<none>"),
                                name
                            ),
                        );
                        current_device_name = Some(name.clone());
                        let stream_reopened = match OutputStream::try_default() {
                            Ok((new_stream, new_handle)) => {
                                _stream = new_stream;
                                stream_handle = new_handle;
                                log_default_output_device("stream rebuilt after device change");
                                sink.stop();
                                match Sink::try_new(&stream_handle) {
                                    Ok(new_sink) => sink = new_sink,
                                    Err(e) => logger::log("ERROR", "AUDIO_DEVICE", &format!("Failed to recreate sink: {:?}", e)),
                                }
                                true
                            }
                            Err(e) => {
                                logger::log("ERROR", "AUDIO_DEVICE", &format!("Failed to reopen output stream after device change: {:?}", e));
                                false
                            }
                        };

                        if stream_reopened {
                            if let Some(ref path) = current_path {
                                if let Ok(file) = File::open(path) {
                                    if let Ok(mut decoder) = open_track_decoder(file, path) {
                                        let cur_pos = if is_playing && !is_paused {
                                            play_start_pos + play_start_instant.elapsed().as_secs_f64()
                                        } else {
                                            play_start_pos
                                        };

                                        let handle = if cur_pos > 0.05 {
                                            let target_dur = Duration::from_secs_f64(cur_pos);
                                            if cur_pos > 0.08 {
                                                let preroll_dur = Duration::from_secs_f64(cur_pos - 0.040);
                                                if decoder.try_seek(preroll_dur).is_ok() {
                                                    let sr = decoder.sample_rate().max(8000) as usize;
                                                    let ch = decoder.channels().max(1) as usize;
                                                    let samples_to_discard = (sr * ch * 40) / 1000;
                                                    for _ in 0..samples_to_discard {
                                                        if decoder.next().is_none() {
                                                            break;
                                                        }
                                                    }
                                                    append_smooth_source(&sink, decoder, glitch_tx.clone())
                                                } else if decoder.try_seek(target_dur).is_err() {
                                                    let skipped = decoder.skip_duration(target_dur);
                                                    append_smooth_source(&sink, skipped, glitch_tx.clone())
                                                } else {
                                                    append_smooth_source(&sink, decoder, glitch_tx.clone())
                                                }
                                            } else if decoder.try_seek(target_dur).is_err() {
                                                let skipped = decoder.skip_duration(target_dur);
                                                append_smooth_source(&sink, skipped, glitch_tx.clone())
                                            } else {
                                                append_smooth_source(&sink, decoder, glitch_tx.clone())
                                            }
                                        } else {
                                            append_smooth_source(&sink, decoder, glitch_tx.clone())
                                        };

                                        current_handle = Some(handle.clone());

                                        if !is_paused && is_playing {
                                            handle.fade_to(user_target_volume, 30);
                                            sink.play();
                                        } else {
                                            sink.pause();
                                        }

                                        play_start_pos = cur_pos;
                                        play_start_instant = Instant::now();
                                    }
                                }
                            } else if !decoder_open_pending {
                                if let Some(ref url) = current_stream_url {
                                    if let Ok(app) = app_handle.lock().map(|handle| handle.clone()) {
                                        if let Some(app) = app {
                                            if let Ok(decoder) = NetworkAudioSource::open(url.clone(), app) {
                                                let handle = append_smooth_source(
                                                    &sink,
                                                    TrackDecoder::Stream(decoder),
                                                    glitch_tx.clone(),
                                                );
                                                current_handle = Some(handle.clone());
                                                if is_playing && !is_paused {
                                                    handle.fade_to(user_target_volume, 30);
                                                    sink.play();
                                                } else {
                                                    sink.pause();
                                                }
                                                play_start_pos = 0.0;
                                                play_start_instant = Instant::now();
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            } else if current_device_name.is_some() {
                logger::log(
                    "ERROR",
                    "AUDIO_DEVICE",
                    &format!("Default output device disappeared; previous device was {:?}", current_device_name),
                );
                current_device_name = None;
            }
        }

        // 1. Process all pending commands
        while let Ok(cmd) = rx.try_recv() {
            match cmd {
                PlayerCmd::SetFadeConfig { mode, duration_secs } => {
                    fade_mode = mode;
                    fade_duration = duration_secs.max(0.1);
                }
                PlayerCmd::SetOutputDevice { device_id } => {
                    if device_id == selected_output_device_id {
                        continue;
                    }
                    match open_output_stream(&device_id) {
                        Ok((new_stream, new_handle, device_name)) => {
                            let current_pos = if is_playing && !is_paused && !is_scrub_holding {
                                play_start_pos + play_start_instant.elapsed().as_secs_f64()
                            } else {
                                play_start_pos
                            };
                            _stream = new_stream;
                            stream_handle = new_handle;
                            current_device_name = device_name;
                            selected_output_device_id = device_id.clone();
                            preloaded_next_loop = false;
                            preloaded_handle = None;
                            active_volume_fade = None;
                            let stream_open_is_pending = decoder_open_pending && current_stream_url.is_some();
                            let restored = if stream_open_is_pending {
                                Ok(None)
                            } else {
                                restore_current_track_on_sink(
                                    &stream_handle,
                                    &mut sink,
                                    current_path.as_deref(),
                                    current_stream_url.as_deref(),
                                    &app_handle,
                                    current_pos,
                                    is_playing && !is_paused && !is_scrub_holding,
                                    user_target_volume,
                                    &glitch_tx,
                                )
                            };
                            match restored {
                                Ok(handle) => current_handle = handle,
                                Err(error) => {
                                    current_handle = None;
                                    logger::log("ERROR", "AUDIO_DEVICE", &format!("Selected output opened but playback could not be restored: {}", error));
                                }
                            }
                            play_start_pos = current_pos;
                            play_start_instant = Instant::now();
                            last_device_check = Instant::now();
                        }
                        Err(error) => logger::log("ERROR", "AUDIO_DEVICE", &format!("Failed to switch output device {:?}: {}", device_id, error)),
                    }
                }
                PlayerCmd::Play {
                    source,
                    offset_secs,
                    volume,
                    duration_hint,
                    repeat_one: rep_opt,
                    fade_out_previous,
                } => {
                    let stream_url = match &source {
                        PlaybackSource::NetworkStream(url) => Some(url.clone()),
                        PlaybackSource::LocalFile(_) => None,
                    };
                    decoder_generation = decoder_generation.wrapping_add(1);
                    let request_id = decoder_generation;
                    decoder_open_pending = true;
                    user_target_volume = volume;
                    preloaded_next_loop = false;
                    preloaded_handle = None;
                    active_volume_fade = None;
                    if let Some(r) = rep_opt {
                        repeat_one = r;
                    }

                    logger::log(
                        "AUDIO",
                        "PLAYER",
                        &format!(
                            "Play command received: {:?} (offset={:.3}s, vol={:.2}, fade_out_previous={}, repeat_one={}, fade_mode={}, fade_duration={:.2}s)",
                            source,
                            offset_secs,
                            volume,
                            fade_out_previous,
                            repeat_one,
                            fade_mode,
                            fade_duration,
                        ),
                    );

                    // Trace each potentially blocking step in track startup. In particular,
                    // malformed/edge-case containers must not silently strand the player loop.
                    let play_stage_started = Instant::now();
                    logger::log(
                        "INFO",
                        "AUDIO_PLAY_STAGE",
                        "Checking active output device before track open",
                    );

                    // Immediately ensure we are routing to the active default audio device
                    if let Some(dev) = system_default_device_if_selected(&selected_output_device_id) {
                        if let Ok(name) = dev.name() {
                            if current_device_name.as_deref() != Some(&name) {
                                logger::log(
                                    "INFO",
                                    "AUDIO_DEVICE",
                                    &format!("Default output changed before Play: {:?} -> {:?}", current_device_name.as_deref().unwrap_or("<none>"), name),
                                );
                                current_device_name = Some(name.clone());
                                match OutputStream::try_default() {
                                    Ok((new_stream, new_handle)) => {
                                        _stream = new_stream;
                                        stream_handle = new_handle;
                                        log_default_output_device("stream reopened before Play");
                                    }
                                    Err(e) => logger::log("ERROR", "AUDIO_DEVICE", &format!("Failed to reopen output stream before Play: {:?}", e)),
                                }
                            }
                        }
                    }

                    logger::log(
                        "INFO",
                        "AUDIO_PLAY_STAGE",
                        &format!(
                            "Output-device check completed after {:.1}ms",
                            play_stage_started.elapsed().as_secs_f64() * 1000.0
                        ),
                    );

                    // Fade the outgoing track only for a user-requested switch.
                    // Automatic queue advances must preserve the current track's full ending.
                    let fade_started = Instant::now();
                    if fade_out_previous && is_playing && !is_paused {
                        if let Some(ref handle) = current_handle {
                            let fade_out_ms = if fade_mode != "off" && fade_duration > 0.05 {
                                (fade_duration.min(0.6).max(0.08) * 1000.0) as u64
                            } else {
                                12
                            };
                            handle.fade_to(0.0, fade_out_ms);
                            handle.wait_until_silent(Duration::from_millis(fade_out_ms + 25));
                        }
                    }

                    logger::log(
                        "INFO",
                        "AUDIO_PLAY_STAGE",
                        &format!(
                            "Outgoing-track fade step completed after {:.1}ms",
                            fade_started.elapsed().as_secs_f64() * 1000.0
                        ),
                    );

                    logger::log(
                        "INFO",
                        "AUDIO_PLAY_STAGE",
                        "Stopping old sink and creating replacement sink",
                    );
                    sink.stop();
                    if let Ok(new_sink) = Sink::try_new(&stream_handle) {
                        sink = new_sink;
                    }
                    logger::log(
                        "INFO",
                        "AUDIO_PLAY_STAGE",
                        &format!(
                            "Sink replacement completed after {:.1}ms total",
                            play_stage_started.elapsed().as_secs_f64() * 1000.0
                        ),
                    );

                    current_path = None;
                    current_stream_url = stream_url;
                    current_handle = None;
                    is_playing = false;
                    is_paused = false;
                    play_start_pos = 0.0;
                    current_volume = 0.0;
                    current_duration = duration_hint.filter(|duration| *duration > 0.0).unwrap_or(0.0);

                    logger::log(
                        "INFO",
                        "AUDIO_PLAY_STAGE",
                        &format!("Queueing decoder initialization off the player thread: {:?}", source),
                    );
                    let decoder_sender = decoder_open_tx.clone();
                    let decoder_source = source.clone();
                    let decoder_app_handle = Arc::clone(&app_handle);
                    let decoder_start = Instant::now();
                    let spawn_result = std::thread::Builder::new()
                        .name(format!("arachnid-decode-{request_id}"))
                        .spawn(move || {
                            logger::log(
                                "INFO",
                                "AUDIO_PLAY_STAGE",
                                &format!("Opening playback source on decoder worker: {:?}", decoder_source),
                            );
                            let source_started = Instant::now();
                            let result = match &decoder_source {
                                PlaybackSource::NetworkStream(url) => {
                                    match decoder_app_handle.lock().ok().and_then(|handle| handle.clone()) {
                                        Some(app) => NetworkAudioSource::open(url.clone(), app).map(TrackDecoder::Stream),
                                        None => Err("Network playback is not available until the application is initialized".to_string()),
                                    }
                                }
                                PlaybackSource::LocalFile(path) => match File::open(path) {
                                    Ok(file) => open_track_decoder(file, path).map_err(|error| format!("Failed to decode audio file: {error}")),
                                    Err(error) => Err(format!("Failed to open audio file: {error}")),
                                },
                            };
                            logger::log("INFO", "AUDIO_PLAY_STAGE", &format!("Audio source initialized in {:.1}ms", source_started.elapsed().as_secs_f64() * 1000.0));

                            let _ = decoder_sender.send(DecoderOpenResult {
                                request_id,
                                source: decoder_source,
                                offset_secs,
                                result,
                                elapsed: decoder_start.elapsed(),
                            });
                        });

                    if let Err(error) = spawn_result {
                        decoder_open_pending = false;
                        let message = format!("Failed to start audio decoder worker: {error}");
                        logger::log("ERROR", "AUDIO", &message);
                        emit_audio_error(&app_handle, message);
                    }
                }
                PlayerCmd::Pause => {
                    active_volume_fade = None;
                    is_scrub_holding = false;
                    if decoder_open_pending {
                        is_paused = true;
                    } else if is_playing && !is_paused {
                        let fade_out_ms = if fade_mode != "off" && fade_duration > 0.05 && current_volume > 0.01 {
                            (fade_duration.min(2.0).max(0.08) * 1000.0) as u64
                        } else {
                            12
                        };
                        if let Some(ref handle) = current_handle {
                            handle.fade_to(0.0, fade_out_ms);
                            handle.wait_until_silent(Duration::from_millis(fade_out_ms + 35));
                        }
                        sink.pause();
                        current_volume = 0.0;
                        is_paused = true;
                        let elapsed = play_start_instant.elapsed().as_secs_f64();
                        play_start_pos = (play_start_pos + elapsed).min(if current_duration > 0.0 { current_duration } else { f64::MAX });
                        logger::log("AUDIO", "PAUSE", &format!("Paused at pos={:.3}s (smoothly faded to exact zero on samples)", play_start_pos));
                    }
                }
                PlayerCmd::Resume => {
                    active_volume_fade = None;
                    is_scrub_holding = false;
                    if decoder_open_pending {
                        is_paused = false;
                    } else if is_playing && is_paused {
                        // Immediately ensure we are routing to the active default audio device
                        if let Some(dev) = system_default_device_if_selected(&selected_output_device_id) {
                            if let Ok(name) = dev.name() {
                                if current_device_name.as_deref() != Some(&name) {
                                    logger::log(
                                        "INFO",
                                        "AUDIO_DEVICE",
                                        &format!("Default output changed before Resume: {:?} -> {:?}", current_device_name.as_deref().unwrap_or("<none>"), name),
                                    );
                                    current_device_name = Some(name.clone());
                                    if let Ok((new_stream, new_handle)) = OutputStream::try_default() {
                                        _stream = new_stream;
                                        stream_handle = new_handle;
                                        log_default_output_device("stream reopened before Resume");
                                        sink.stop();
                                        if let Ok(new_sink) = Sink::try_new(&stream_handle) {
                                            sink = new_sink;
                                        }
                                        if let Some(ref path) = current_path {
                                            if let Ok(file) = File::open(path) {
                                                if let Ok(mut decoder) = open_track_decoder(file, path) {
                                                    let handle = if play_start_pos > 0.05 {
                                                        let target_dur = Duration::from_secs_f64(play_start_pos);
                                                        if decoder.try_seek(target_dur).is_err() {
                                                            let skipped = decoder.skip_duration(target_dur);
                                                            append_smooth_source(&sink, skipped, glitch_tx.clone())
                                                        } else {
                                                            append_smooth_source(&sink, decoder, glitch_tx.clone())
                                                        }
                                                    } else {
                                                        append_smooth_source(&sink, decoder, glitch_tx.clone())
                                                    };
                                                    current_handle = Some(handle);
                                                }
                                            }
                                        } else if let Some(ref url) = current_stream_url {
                                            if let Ok(app) = app_handle.lock().map(|handle| handle.clone()) {
                                                if let Some(app) = app {
                                                    if let Ok(decoder) = NetworkAudioSource::open(url.clone(), app) {
                                                        current_handle = Some(append_smooth_source(
                                                            &sink,
                                                            TrackDecoder::Stream(decoder),
                                                            glitch_tx.clone(),
                                                        ));
                                                        play_start_pos = 0.0;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        is_paused = false;
                        play_start_instant = Instant::now();

                        let fade_in_ms = if fade_mode != "off" && fade_duration > 0.05 && user_target_volume > 0.01 {
                            (fade_duration.min(2.0).max(0.08) * 1000.0) as u64
                        } else {
                            15
                        };
                        if let Some(ref handle) = current_handle {
                            handle.fade_to(user_target_volume, fade_in_ms);
                        }
                        sink.play();
                        current_volume = user_target_volume;
                        logger::log("AUDIO", "RESUME", &format!("Resumed from pos={:.3}s (vol={:.2})", play_start_pos, user_target_volume));
                    }
                }
                PlayerCmd::Stop { fade_out } => {
                    decoder_generation = decoder_generation.wrapping_add(1);
                    decoder_open_pending = false;
                    active_volume_fade = None;
                    is_scrub_holding = false;
                    if is_playing && !is_paused {
                        if let Some(ref handle) = current_handle {
                            let fade_out_ms = if fade_out && fade_mode != "off" && current_volume > 0.01 {
                                (fade_duration.min(2.0).max(0.08) * 1000.0) as u64
                            } else {
                                12
                            };
                            handle.fade_to(0.0, fade_out_ms);
                            handle.wait_until_silent(Duration::from_millis(fade_out_ms + 25));
                        }
                    }
                    sink.stop();
                    current_volume = 0.0;
                    is_playing = false;
                    is_paused = false;
                    current_path = None;
                    current_stream_url = None;
                    play_start_pos = 0.0;
                    preloaded_next_loop = false;
                    current_handle = None;
                    logger::log("AUDIO", "STOP", "Playback stopped and queue cleared");
                }
                PlayerCmd::ScrubHold => {
                    active_volume_fade = None;
                    if is_playing && !is_paused && !is_scrub_holding {
                        if let Some(ref handle) = current_handle {
                            handle.fade_to(0.0, 10);
                            handle.wait_until_silent(Duration::from_millis(25));
                        }
                        sink.pause();
                        current_volume = 0.0;
                        is_scrub_holding = true;
                        let elapsed = play_start_instant.elapsed().as_secs_f64();
                        play_start_pos = (play_start_pos + elapsed).min(if current_duration > 0.0 { current_duration } else { f64::MAX });
                        logger::log("AUDIO", "SEEK", "ScrubHold: audio held in silence for scrubbing");
                    }
                }
                PlayerCmd::ScrubCancel => {
                    if is_scrub_holding {
                        is_scrub_holding = false;
                        if is_playing && !is_paused {
                            if let Some(ref handle) = current_handle {
                                handle.fade_to(user_target_volume, 15);
                            }
                            sink.play();
                            current_volume = user_target_volume;
                            logger::log("AUDIO", "SEEK", "ScrubCancel: audio resumed from pre-scrub position");
                        }
                    }
                }
                PlayerCmd::Seek { position_secs } => {
                    if current_stream_url.is_some() {
                        logger::log("INFO", "SEEK", "Ignoring seek request for a live network stream");
                        continue;
                    }
                    let t0 = Instant::now();
                    let max_dur = if current_duration > 0.1 { current_duration - 0.05 } else { position_secs };
                    let safe_pos = position_secs.max(0.0).min(max_dur);
                    let target_dur = Duration::from_secs_f64(safe_pos);
                    preloaded_next_loop = false;
                    active_volume_fade = None;

                    let should_resume = !is_paused;
                    is_scrub_holding = false;

                    logger::log("AUDIO", "SEEK", &format!("Seek requested: target={:.3}s (safe={:.3}s, total_dur={:.3}s, is_paused={}, should_resume={})", position_secs, safe_pos, current_duration, is_paused, should_resume));

                    // Micro-fade playing sound to exact 0.0 over 10ms before stopping sink
                    if is_playing {
                        if let Some(ref handle) = current_handle {
                            handle.fade_to(0.0, 10);
                            handle.wait_until_silent(Duration::from_millis(25));
                        }
                    }
                    sink.stop();

                    // Discard old sink queue and create fresh Sink instance
                    if let Ok(new_sink) = Sink::try_new(&stream_handle) {
                        sink = new_sink;
                    }

                    let mut seek_done = false;

                    // Open fresh decoder at seek target position with pre-roll flush to prime MDCT filters
                    if let Some(ref path) = current_path {
                        if let Ok(file) = File::open(path) {
                            if let Ok(mut decoder) = open_track_decoder(file, path) {
                                let handle = if safe_pos > 0.05 {
                                    if safe_pos > 0.08 {
                                        let preroll_dur = Duration::from_secs_f64(safe_pos - 0.040);
                                        if decoder.try_seek(preroll_dur).is_ok() {
                                            let sr = decoder.sample_rate().max(8000) as usize;
                                            let ch = decoder.channels().max(1) as usize;
                                            let samples_to_discard = (sr * ch * 40) / 1000;
                                            for _ in 0..samples_to_discard {
                                                if decoder.next().is_none() {
                                                    break;
                                                }
                                            }
                                            append_smooth_source(&sink, decoder, glitch_tx.clone())
                                        } else if decoder.try_seek(target_dur).is_err() {
                                            let skipped = decoder.skip_duration(target_dur);
                                            append_smooth_source(&sink, skipped, glitch_tx.clone())
                                        } else {
                                            append_smooth_source(&sink, decoder, glitch_tx.clone())
                                        }
                                    } else if decoder.try_seek(target_dur).is_err() {
                                        let skipped = decoder.skip_duration(target_dur);
                                        append_smooth_source(&sink, skipped, glitch_tx.clone())
                                    } else {
                                        append_smooth_source(&sink, decoder, glitch_tx.clone())
                                    }
                                } else {
                                    append_smooth_source(&sink, decoder, glitch_tx.clone())
                                };

                                current_handle = Some(handle.clone());

                                if should_resume {
                                    handle.fade_to(user_target_volume, 20);
                                    sink.play();
                                    current_volume = user_target_volume;
                                } else {
                                    sink.pause();
                                    current_volume = 0.0;
                                }

                                seek_done = true;
                            }
                        }
                    }

                    if !seek_done {
                        let _ = sink.try_seek(target_dur);
                        if should_resume {
                            sink.play();
                            current_volume = user_target_volume;
                        } else {
                            sink.pause();
                            current_volume = 0.0;
                        }
                    }

                    play_start_pos = safe_pos;
                    play_start_instant = Instant::now();

                    // A seek from the ended/stopped state can reopen the decoder and start
                    // the sink because `should_resume` is true when not paused. Keep the
                    // player's logical state in sync with that resumed source; otherwise
                    // the monitor loop suppresses all periodic time-update events.
                    if seek_done && should_resume {
                        is_playing = true;
                        is_paused = false;
                    }

                    logger::log("AUDIO", "SEEK", &format!("Seek completed in {:.2}ms (clean sink created)", t0.elapsed().as_secs_f64() * 1000.0));

                    // Immediately update shared state and emit time-update
                    if let Ok(mut s) = shared_state.lock() {
                        s.position = safe_pos;
                        s.is_playing = is_playing;
                        if seek_done {
                            s.track_ended = false;
                        }
                    }
                    if let Ok(guard) = app_handle.lock() {
                        if let Some(ref handle) = *guard {
                            let _ = handle.emit(
                                "audio://time-update",
                                serde_json::json!({
                                    "position": safe_pos,
                                    "duration": current_duration,
                                }),
                            );
                        }
                    }
                }
                PlayerCmd::SetVolume { volume } => {
                    user_target_volume = volume;
                    if !is_paused && !is_scrub_holding {
                        current_volume = volume;
                        if let Some(ref handle) = current_handle {
                            handle.fade_to(volume, 20);
                        }
                    }
                }
                PlayerCmd::SetRepeatOne { repeat_one: rep } => {
                    if repeat_one && !rep {
                        // User turned off repeat-one: purge any preloaded loop so it never plays!
                        if preloaded_next_loop {
                            preloaded_next_loop = false;
                            preloaded_handle = None;
                            if is_playing {
                                let elapsed = play_start_instant.elapsed().as_secs_f64();
                                let cur_pos = play_start_pos + elapsed;
                                sink.stop();
                                if let Ok(new_sink) = Sink::try_new(&stream_handle) {
                                    sink = new_sink;
                                }
                                if let Some(ref path) = current_path {
                                    if let Ok(file) = File::open(path) {
                                        if let Ok(mut decoder) = open_track_decoder(file, path) {
                                            let handle = if cur_pos > 0.05 {
                                                let target_dur = Duration::from_secs_f64(cur_pos);
                                                if decoder.try_seek(target_dur).is_err() {
                                                    let skipped = decoder.skip_duration(target_dur);
                                                    append_smooth_source(&sink, skipped, glitch_tx.clone())
                                                } else {
                                                    append_smooth_source(&sink, decoder, glitch_tx.clone())
                                                }
                                            } else {
                                                append_smooth_source(&sink, decoder, glitch_tx.clone())
                                            };
                                            handle.fade_to(user_target_volume, 10);
                                            current_handle = Some(handle);
                                            if !is_paused {
                                                sink.play();
                                            }
                                            play_start_pos = cur_pos;
                                            play_start_instant = Instant::now();
                                        }
                                    }
                                }
                            }
                        }
                    }
                    repeat_one = rep;
                }
            }
        }

        while let Ok(opened) = decoder_open_rx.try_recv() {
            if opened.request_id != decoder_generation || !decoder_open_pending {
                // A newer play/stop request superseded this slow decoder probe.
                continue;
            }
            decoder_open_pending = false;

            match opened.result {
                Ok(mut decoder) => {
                    logger::log(
                        "INFO",
                        "AUDIO_PLAY_STAGE",
                        &format!(
                            "Decoder became available after {:.1}ms",
                            opened.elapsed.as_secs_f64() * 1000.0
                        ),
                    );
                    if let Some(duration) = decoder.total_duration() {
                        let seconds = duration.as_secs_f64();
                        if seconds > 0.0 {
                            current_duration = seconds;
                        }
                    }
                    logger::log(
                        "AUDIO",
                        "DECODER",
                        &format!(
                            "Opened file: channels={}, sample_rate={}Hz, duration={:.2}s",
                            decoder.channels(),
                            decoder.sample_rate(),
                            current_duration
                        ),
                    );

                    let safe_offset = opened.offset_secs.max(0.0);
                    let handle = if safe_offset > 0.05 {
                        let offset = Duration::from_secs_f64(safe_offset);
                        if safe_offset > 0.08 {
                            let preroll = Duration::from_secs_f64(safe_offset - 0.040);
                            if decoder.try_seek(preroll).is_ok() {
                                let samples_to_discard =
                                    (decoder.sample_rate().max(8000) as usize
                                        * decoder.channels().max(1) as usize
                                        * 40)
                                        / 1000;
                                for _ in 0..samples_to_discard {
                                    if decoder.next().is_none() {
                                        break;
                                    }
                                }
                                append_smooth_source(&sink, decoder, glitch_tx.clone())
                            } else if decoder.try_seek(offset).is_ok() {
                                append_smooth_source(&sink, decoder, glitch_tx.clone())
                            } else {
                                let skipped = decoder.skip_duration(offset);
                                append_smooth_source(&sink, skipped, glitch_tx.clone())
                            }
                        } else if decoder.try_seek(offset).is_ok() {
                            append_smooth_source(&sink, decoder, glitch_tx.clone())
                        } else {
                            let skipped = decoder.skip_duration(offset);
                            append_smooth_source(&sink, skipped, glitch_tx.clone())
                        }
                    } else {
                        append_smooth_source(&sink, decoder, glitch_tx.clone())
                    };

                    play_start_pos = safe_offset;
                    current_handle = Some(handle.clone());
                    match opened.source {
                        PlaybackSource::LocalFile(path) => { current_path = Some(path); current_stream_url = None; }
                        PlaybackSource::NetworkStream(url) => { current_path = None; current_stream_url = Some(url); }
                    }
                    play_start_instant = Instant::now();
                    is_playing = true;
                    handle.set_gain_immediately(user_target_volume);
                    if is_paused {
                        sink.pause();
                        current_volume = 0.0;
                    } else {
                        sink.play();
                        current_volume = user_target_volume;
                    }
                    if let Ok(guard) = app_handle.lock() {
                        if let Some(app) = guard.as_ref() {
                            let _ = app.emit("audio://playback-state", !is_paused);
                        }
                    }
                }
                Err(error) => {
                    logger::log(
                        "ERROR",
                        "AUDIO",
                        &format!("Decoder initialization failed for {:?}: {}", opened.source, error),
                    );
                    is_playing = false;
                    is_paused = false;
                    current_path = None;
                    current_stream_url = None;
                    current_handle = None;
                    current_duration = 0.0;
                    play_start_pos = 0.0;
                    emit_audio_error(
                        &app_handle,
                        format!("Failed to initialize playback source {:?}: {error}", opened.source),
                    );
                }
            }
        }

        // 2. Monitor playback position, active volume fade, and track end
        if let Some((start_time, from_vol, to_vol, dur)) = active_volume_fade {
            let elapsed = start_time.elapsed();
            if elapsed >= dur {
                if let Some(ref handle) = current_handle {
                    handle.fade_to(to_vol, 10);
                }
                current_volume = to_vol;
                active_volume_fade = None;
            } else {
                let t = elapsed.as_secs_f32() / dur.as_secs_f32();
                let smooth_t = t * t * (3.0 - 2.0 * t);
                let vol = from_vol + (to_vol - from_vol) * smooth_t;
                if let Some(ref handle) = current_handle {
                    handle.fade_to(vol, 10);
                }
                current_volume = vol;
            }
        }

        if is_playing && !is_paused {
            let elapsed = play_start_instant.elapsed().as_secs_f64();
            let current_pos = play_start_pos + elapsed;

            // The normal "track_change_and_pause" mode must leave the whole
            // track audible for automatic queue advance, even in "always" mode.
            // Preserve the existing "always" fade only for repeat-one looping.
            let should_fade_at_end = fade_mode == "always" && repeat_one;
            if should_fade_at_end && fade_duration > 0.1 && current_duration > fade_duration {
                let remaining = current_duration - current_pos;
                if remaining <= fade_duration && remaining >= 0.0 {
                    let t = (remaining / fade_duration) as f32;
                    let smooth_t = t * t * (3.0 - 2.0 * t);
                    current_volume = user_target_volume * smooth_t;
                    if let Some(ref handle) = current_handle {
                        handle.fade_to(current_volume, 10);
                    }
                } else if remaining < 0.0 {
                    // Track is past end duration: keep volume strictly at zero, never spike back up!
                    current_volume = 0.0;
                    if let Some(ref handle) = current_handle {
                        handle.fade_to(0.0, 10);
                    }
                } else if current_volume < user_target_volume {
                    current_volume = user_target_volume;
                    if let Some(ref handle) = current_handle {
                        handle.fade_to(current_volume, 10);
                    }
                }
            }

            // Seamless repeat pre-loading:
            // When 1.5s remain and repeat_one is active, preload and append next loop into sink queue!
            if repeat_one && current_stream_url.is_none() && !preloaded_next_loop && current_duration > 3.0 && current_pos >= current_duration - 1.5 {
                if let Some(ref path) = current_path {
                    if let Ok(file) = File::open(path) {
                        if let Ok(decoder) = open_track_decoder(file, path) {
                            let handle = append_smooth_source(&sink, decoder, glitch_tx.clone());
                            handle.fade_to(user_target_volume, 15);
                            preloaded_handle = Some(handle);
                            preloaded_next_loop = true;
                            logger::log("AUDIO", "REPEAT", "Preloaded next loop into gapless sink queue");
                        }
                    }
                }
            }

            // Check if track reached end or looped
            if repeat_one && preloaded_next_loop && sink.len() == 1 {
                // The first source finished and seamlessly transitioned to the preloaded second source with ZERO gap!
                preloaded_next_loop = false;
                current_handle = preloaded_handle.take();
                play_start_pos = 0.0;
                play_start_instant = Instant::now();
                logger::log("AUDIO", "REPEAT", "Seamless loop transition completed");

                if let Ok(mut s) = shared_state.lock() {
                    s.loop_repeated = true;
                    s.position = 0.0;
                }

                if let Ok(guard) = app_handle.lock() {
                    if let Some(ref handle) = *guard {
                        let _ = handle.emit("audio://loop-repeat", ());
                        let _ = handle.emit(
                            "audio://time-update",
                            serde_json::json!({
                                "position": 0.0,
                                "duration": current_duration,
                            }),
                        );
                    }
                }
            } else if !repeat_one && preloaded_next_loop && sink.len() == 1 {
                // Repeat was turned off after preloading: do NOT play the second loop! Stop and end track cleanly.
                preloaded_next_loop = false;
                preloaded_handle = None;
                current_handle = None;
                sink.stop();
                if let Ok(new_sink) = Sink::try_new(&stream_handle) {
                    sink = new_sink;
                }
                is_playing = false;
                is_paused = false;
                play_start_pos = 0.0;

                if let Ok(mut s) = shared_state.lock() {
                    s.track_ended = true;
                    s.is_playing = false;
                    s.position = 0.0;
                }

                if let Ok(guard) = app_handle.lock() {
                    if let Some(ref handle) = *guard {
                        let _ = handle.emit("audio://track-ended", ());
                        let _ = handle.emit(
                            "audio://time-update",
                            serde_json::json!({
                                "position": 0.0,
                                "duration": current_duration,
                            }),
                        );
                    }
                }
            } else if sink.empty()
                || (should_fade_at_end && current_duration > 1.0 && current_pos >= current_duration + 0.1)
                || (current_duration > 1.0 && current_pos >= current_duration + 2.0)
            {
                if repeat_one && current_stream_url.is_none() {
                    if let Some(ref path) = current_path {
                        if let Ok(file) = File::open(path) {
                            if let Ok(decoder) = open_track_decoder(file, path) {
                                let handle = append_smooth_source(&sink, decoder, glitch_tx.clone());
                                handle.fade_to(user_target_volume, 15);
                                current_handle = Some(handle);
                                sink.play();
                                play_start_pos = 0.0;
                                play_start_instant = Instant::now();

                                if let Ok(mut s) = shared_state.lock() {
                                    s.loop_repeated = true;
                                    s.position = 0.0;
                                }

                                if let Ok(guard) = app_handle.lock() {
                                    if let Some(ref handle) = *guard {
                                        let _ = handle.emit("audio://loop-repeat", ());
                                        let _ = handle.emit(
                                            "audio://time-update",
                                            serde_json::json!({
                                                "position": 0.0,
                                                "duration": current_duration,
                                            }),
                                        );
                                    }
                                }
                            }
                        }
                    }
                } else {
                    is_playing = false;
                    is_paused = false;
                    play_start_pos = 0.0;
                    preloaded_next_loop = false;
                    current_handle = None;

                    if let Ok(mut s) = shared_state.lock() {
                        s.track_ended = true;
                        s.is_playing = false;
                        s.position = 0.0;
                    }

                    if let Ok(guard) = app_handle.lock() {
                        if let Some(ref handle) = *guard {
                            let _ = handle.emit("audio://track-ended", ());
                            let _ = handle.emit(
                                "audio://time-update",
                                serde_json::json!({
                                    "position": 0.0,
                                    "duration": current_duration,
                                }),
                            );
                        }
                    }
                }
            } else if last_emit_instant.elapsed().as_millis() >= 250 {
                last_emit_instant = Instant::now();
                diagnostic_time_updates += 1;
                if let Ok(guard) = app_handle.lock() {
                    if let Some(ref handle) = *guard {
                        let _ = handle.emit(
                            "audio://time-update",
                            serde_json::json!({
                                "position": current_pos,
                                "duration": current_duration,
                            }),
                        );
                    }
                }
            }
        }

        // Drain sample-level reports but write at most one summary per second to avoid log I/O storms.
        while let Ok(glitch) = glitch_rx.try_recv() {
            diagnostic_glitch_reports_drained += 1;
            glitch_count += 1;
            glitch_max_delta = glitch_max_delta.max(glitch.delta);
            if first_glitch.is_none() {
                first_glitch = Some(glitch.clone());
            }
            last_glitch = Some(glitch);
        }

        if last_diagnostic_log.elapsed() >= Duration::from_secs(30) {
            logger::log(
                "INFO",
                "AUDIO_DIAGNOSTICS",
                &format!(
                    "playing={} paused={} time_update_emits={} glitch_reports_drained={}",
                    is_playing,
                    is_paused,
                    diagnostic_time_updates,
                    diagnostic_glitch_reports_drained,
                ),
            );
            diagnostic_time_updates = 0;
            diagnostic_glitch_reports_drained = 0;
            last_diagnostic_log = Instant::now();
        }

        if glitch_window_start.elapsed() >= Duration::from_secs(1) {
            if let (Some(first), Some(last)) = (first_glitch.as_ref(), last_glitch.as_ref()) {
                let playback_position = if is_playing && !is_paused {
                    play_start_pos + play_start_instant.elapsed().as_secs_f64()
                } else {
                    play_start_pos
                };
                logger::log(
                    "AUDIO",
                    "POP_DETECTED",
                    &format!(
                        "{} decoded-PCM sample discontinuities (threshold=14000) in 1s; max_delta={}, first={:+}->{:+} at source={:.3}s sample={} ch={}, last={:+}->{:+} at source={:.3}s sample={} ch={}, track={:?}, playback_position={:.3}s",
                        glitch_count,
                        glitch_max_delta,
                        first.prev_val,
                        first.curr_val,
                        first.time_secs,
                        first.sample_pos,
                        first.channel,
                        last.prev_val,
                        last.curr_val,
                        last.time_secs,
                        last.sample_pos,
                        last.channel,
                        current_path,
                        playback_position,
                    ),
                );
            }
            glitch_window_start = Instant::now();
            glitch_count = 0;
            glitch_max_delta = 0;
            first_glitch = None;
            last_glitch = None;
        }

        // 3. Keep shared state synchronized for instant query
        {
            if let Ok(mut s) = shared_state.lock() {
                s.is_playing = is_playing && !is_paused;
                s.is_paused = is_paused;
                s.volume = current_volume;
                s.repeat_one = repeat_one;
                s.duration = current_duration;
                s.current_path = current_path.clone();
                if is_playing && !is_paused {
                    let elapsed = play_start_instant.elapsed().as_secs_f64();
                    s.position = play_start_pos + elapsed;
                } else {
                    s.position = play_start_pos;
                }
            }
        }

        std::thread::sleep(Duration::from_millis(5));
    }
}
