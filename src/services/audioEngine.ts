import { FadeMode } from '../types/music';
import { isTauri, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { logger } from './logger';

export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

export const EQ_PRESETS = [
  { name: 'Flat', values: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { name: 'Bass Boost', values: [7, 6, 4, 2, 0, 0, 0, 0, 0, 0] },
  { name: 'Treble Boost', values: [0, 0, 0, 0, 0, 1, 3, 5, 7, 8] },
  { name: 'Rock', values: [4, 3, -1, -2, -1, 1, 3, 4, 5, 5] },
  { name: 'Electronic', values: [6, 5, 2, 0, -2, 1, 3, 5, 6, 6] },
  { name: 'Vocal / Acoustic', values: [-2, -1, 0, 2, 4, 4, 3, 2, 1, 0] },
  { name: 'Classical / Jazz', values: [3, 2, 1, 1, -1, -1, 0, 2, 3, 4] },
];

/**
 * High-Performance Native Audio Engine (Arachnid Architecture)
 *
 * Native-only audio playback through Rodio + Symphonia; no browser media element
 * or second playback path is maintained.
 */
class AudioEngine {
  private isUsingNative: boolean = false;
  private isUsingStream: boolean = false;
  private currentStreamUrl: string | null = null;

  // Playback State
  private isPlaying: boolean = false;
  private playbackPosition: number = 0;
  private currentTrackDuration: number = 0;

  // Callbacks
  private onTimeUpdateCallback?: (time: number) => void;
  private onDurationCallback?: (duration: number) => void;
  private onEndCallback?: () => void;
  private onPlayCallback?: () => void;
  private onPauseCallback?: () => void;
  private onErrorCallback?: (err: any) => void;
  private onStreamMetadataCallback?: (url: string, title: string) => void;
  private onLoopRepeatCallback?: () => void;

  // Configuration
  private targetVolume: number = 0.85;
  private isMuted: boolean = false;
  private fadeMode: FadeMode = 'track_change_and_pause';
  private fadeDuration: number = 2.0;
  private repeatMode: 'off' | 'all' | 'one' = 'all';
  private isScrubbing: boolean = false;
  private visualizerDataCache = new Uint8Array(16);
  private seekLatchUntil: number = 0;
  private latchedPosition: number = 0;

  constructor() {
    if (isTauri()) this.initNativeListeners();
  }

  private initNativeListeners() {
    listen<{ position: number; duration: number }>('audio://time-update', (event) => {
      const { position, duration } = event.payload;
      if (duration > 0 && (!this.currentTrackDuration || this.currentTrackDuration <= 0)) {
        this.currentTrackDuration = duration;
        this.onDurationCallback?.(duration);
      }

      // If we recently seeked, ignore stale updates that were in-flight
      if (Date.now() < this.seekLatchUntil) {
        if (Math.abs(position - this.latchedPosition) < 0.75) {
          this.seekLatchUntil = 0;
          this.playbackPosition = position;
          if (!this.isScrubbing) {
            this.onTimeUpdateCallback?.(position);
          }
        }
        return;
      }

      if (!this.isScrubbing) {
        this.playbackPosition = position;
        this.onTimeUpdateCallback?.(position);
      }
    }).catch(() => {});

    listen('audio://track-ended', () => {
      this.isPlaying = false;
      this.isUsingStream = false;
      this.playbackPosition = 0;
      this.seekLatchUntil = 0;
      this.onEndCallback?.();
    }).catch(() => {});

    listen<boolean>('audio://playback-state', (event) => {
      this.isUsingNative = true;
      this.isPlaying = event.payload;
      if (event.payload) this.onPlayCallback?.();
      else this.onPauseCallback?.();
    }).catch(() => {});

    listen<string>('audio://error', (event) => {
      this.isPlaying = false;
      this.isUsingNative = false;
      this.isUsingStream = false;
      this.onPauseCallback?.();
      this.onErrorCallback?.(new Error(event.payload));
    }).catch(() => {});

    listen<{ url: string; title: string }>('audio://stream-metadata', event => {
      if (typeof event.payload?.url === 'string' && typeof event.payload.title === 'string') {
        this.onStreamMetadataCallback?.(event.payload.url, event.payload.title);
      }
    }).catch(() => {});

    listen('audio://loop-repeat', () => {
      if (this.repeatMode !== 'one') {
        this.isPlaying = false;
        this.playbackPosition = 0;
        this.seekLatchUntil = 0;
        this.onEndCallback?.();
        return;
      }
      this.playbackPosition = 0;
      this.seekLatchUntil = 0;
      this.onLoopRepeatCallback?.();
      this.onTimeUpdateCallback?.(0);
    }).catch(() => {});
  }

  public setCallbacks(callbacks: {
    onTimeUpdate?: (time: number) => void;
    onDuration?: (duration: number) => void;
    onEnded?: () => void;
    onPlay?: () => void;
    onPause?: () => void;
    onError?: (err: any) => void;
    onStreamMetadata?: (url: string, title: string) => void;
    onLoopRepeat?: () => void;
  }) {
    this.onTimeUpdateCallback = callbacks.onTimeUpdate;
    this.onDurationCallback = callbacks.onDuration;
    this.onEndCallback = callbacks.onEnded;
    this.onPlayCallback = callbacks.onPlay;
    this.onPauseCallback = callbacks.onPause;
    this.onErrorCallback = callbacks.onError;
    this.onStreamMetadataCallback = callbacks.onStreamMetadata;
    this.onLoopRepeatCallback = callbacks.onLoopRepeat;
  }

  public setOutputDevice(deviceId: string): Promise<void> {
    if (!isTauri()) return Promise.resolve();
    return invoke<void>('native_set_output_device', { deviceId });
  }

  public setFadeConfig(mode: FadeMode, durationSec: number) {
    this.fadeMode = mode;
    this.fadeDuration = Math.max(0.2, durationSec);

    if (isTauri()) {
      invoke('native_set_fade_config', {
        mode: this.fadeMode,
        durationSecs: this.fadeDuration,
      }).catch(() => {});
    }
  }

  public setRepeatMode(mode: 'off' | 'all' | 'one') {
    if (this.repeatMode === mode) return;
    this.repeatMode = mode;

    if (isTauri()) {
      invoke('native_set_repeat_one', { repeatOne: mode === 'one' }).catch(() => {});
    }
  }

  public setScrubbing(isScrubbing: boolean): void {
    this.isScrubbing = isScrubbing;
  }

  public scrubHold(): void {
    if (this.isUsingNative) invoke('native_scrub_hold').catch(() => {});
  }

  public scrubCancel(): void {
    if (this.isUsingNative) invoke('native_scrub_cancel').catch(() => {});
  }

  public getEffectiveVolume(): number {
    return this.isMuted ? 0 : this.targetVolume;
  }

  public setVolume(vol: number): void {
    this.targetVolume = Math.max(0, Math.min(1, vol));
    if (isTauri()) {
      invoke('native_set_volume', { volume: this.getEffectiveVolume() }).catch(() => {});
    }
  }

  public setMuted(muted: boolean): void {
    this.isMuted = muted;
    if (isTauri()) {
      invoke('native_set_volume', { volume: this.getEffectiveVolume() }).catch(() => {});
    }
  }

  public async playTrack(
    _src: string,
    autoPlay: boolean = true,
    isTrackChange: boolean = true,
    durationHint?: number,
    nativePath?: string,
    fadeOutPrevious: boolean = true
  ): Promise<void> {
    this.isUsingStream = false;
    this.currentStreamUrl = null;
    if (isTrackChange) {
      this.playbackPosition = 0;
      this.latchedPosition = 0;
      this.seekLatchUntil = 0;
      this.currentTrackDuration = 0;
    }

    if (durationHint && durationHint > 0) {
      this.currentTrackDuration = durationHint;
      this.onDurationCallback?.(durationHint);
    }

    if (!isTauri() || !nativePath) {
      this.isUsingNative = false;
      this.isPlaying = false;
      const error = new Error('Native audio playback requires the Tauri app and a local track path.');
      logger.error('AUDIO_ENGINE', error.message);
      this.onErrorCallback?.(error);
      return;
    }

    this.isUsingNative = true;
    this.isPlaying = false;

    try {
      await invoke('native_set_fade_config', {
        mode: this.fadeMode,
        durationSecs: this.fadeDuration,
      });

      await invoke('native_play', {
        path: nativePath,
        offsetSecs: 0.0,
        volume: this.getEffectiveVolume(),
        durationHint: durationHint || null,
        repeatOne: this.repeatMode === 'one',
        fadeOutPrevious,
      });

      await invoke('native_set_repeat_one', {
        repeatOne: this.repeatMode === 'one',
      });

      this.playbackPosition = 0;
      if (!autoPlay) await this.pause();
    } catch (error) {
      this.isUsingNative = false;
      this.isPlaying = false;
      console.error('Native audio player failed to start:', error);
      this.onErrorCallback?.(error);
    }
  }

  public async playStream(url: string): Promise<void> {
    if (!isTauri()) throw new Error('Network stream playback requires the desktop app.');
    this.isUsingNative = true;
    this.isUsingStream = true;
    this.currentStreamUrl = url;
    this.isPlaying = false;
    this.playbackPosition = 0;
    this.currentTrackDuration = 0;
    try {
      await invoke('native_set_fade_config', {
        mode: this.fadeMode,
        durationSecs: this.fadeDuration,
      });
      await invoke('native_play_stream', {
        url,
        volume: this.getEffectiveVolume(),
        fadeOutPrevious: true,
      });
    } catch (error) {
      this.isUsingStream = false;
      this.isUsingNative = false;
      this.onErrorCallback?.(error);
      throw error;
    }
  }

  public async pause(): Promise<void> {
    if (!this.isUsingNative || !isTauri()) return;
    try {
      await invoke('native_pause');
      this.isPlaying = false;
      this.onPauseCallback?.();
    } catch (error) {
      this.onErrorCallback?.(error);
    }
  }

  public async resume(): Promise<void> {
    if (this.isPlaying || !isTauri()) return;
    if (this.currentStreamUrl && !this.isUsingStream) {
      await this.playStream(this.currentStreamUrl);
      return;
    }
    if (!this.isUsingNative) return;
    try {
      await invoke('native_resume');
      this.isPlaying = true;
      this.onPlayCallback?.();
    } catch (error) {
      this.onErrorCallback?.(error);
    }
  }

  public stop(fadeOut: boolean = false): void {
    this.isPlaying = false;
    this.playbackPosition = 0;
    if (this.isUsingNative && isTauri()) {
      invoke('native_stop', { fadeOut }).catch((error) => this.onErrorCallback?.(error));
    }
    this.isUsingNative = false;
    this.isUsingStream = false;
    this.currentStreamUrl = null;
  }

  public seek(seconds: number): void {
    const dur = this.getDuration();
    const maxSafe = dur > 0.1 ? dur - 0.05 : seconds;
    const safeSec = Math.max(0, Math.min(maxSafe, seconds));

    logger.audio('AUDIO_ENGINE', `seek(${seconds.toFixed(3)}s) -> safeSec=${safeSec.toFixed(3)}s, isUsingNative=${this.isUsingNative}, isPlaying=${this.isPlaying}`);
    this.playbackPosition = safeSec;
    this.latchedPosition = safeSec;
    this.seekLatchUntil = Date.now() + 350;

    if (this.isUsingNative && isTauri() && !this.isUsingStream) {
      invoke('native_seek', { seconds: safeSec }).catch((error) => this.onErrorCallback?.(error));
      this.onTimeUpdateCallback?.(safeSec);
      if ('mediaSession' in navigator && dur > 0) {
        try {
          navigator.mediaSession.setPositionState({
            duration: dur,
            playbackRate: 1,
            position: safeSec,
          });
        } catch (_) {}
      }
    }
  }

  public getCurrentTime(): number {
    return this.playbackPosition;
  }

  public getDuration(): number {
    return this.currentTrackDuration;
  }

  public getVisualizerData(): Uint8Array {
    if (this.isPlaying) {
      const now = Date.now() / 150;
      for (let i = 0; i < 16; i++) {
        const val = Math.sin(now + i * 0.8) * 0.5 + 0.5;
        this.visualizerDataCache[i] = Math.round(val * 180 + 40);
      }
    } else {
      this.visualizerDataCache.fill(0);
    }
    return this.visualizerDataCache;
  }

  public setEqGain(_bandIndex: number, _gainDb: number): void {}
  public applyEqPreset(_values: number[]): void {}
}

export const audioEngine = new AudioEngine();
