import { clampSfxSpec, type CustomSfxSpec, type SfxPreset, type SfxSpec } from '@patchwork/shared';

const presets: Record<SfxPreset, CustomSfxSpec> = {
  boing: { wave: 'sine', freq: 180, endFreq: 390, duration: 0.23, gain: 0.16 },
  laser: { wave: 'sawtooth', freq: 1350, endFreq: 160, duration: 0.15, gain: 0.10 },
  explosion: { wave: 'triangle', freq: 95, endFreq: 30, duration: 0.44, gain: 0.23 },
  chime: { wave: 'sine', freq: 880, endFreq: 1047, duration: 0.38, gain: 0.12 },
  powerup: { wave: 'triangle', freq: 330, endFreq: 1320, duration: 0.31, gain: 0.15 },
  bump: { wave: 'sine', freq: 125, endFreq: 65, duration: 0.09, gain: 0.17 },
  drop: { wave: 'triangle', freq: 520, endFreq: 52, duration: 0.55, gain: 0.24 },
  glitch: { wave: 'square', freq: 620, endFreq: 210, duration: 0.12, gain: 0.075 },
  alarm: { wave: 'sawtooth', freq: 440, endFreq: 810, duration: 0.48, gain: 0.09 },
  tick: { wave: 'square', freq: 1100, duration: 0.032, gain: 0.055 },
};

export class AudioSynth {
  private context?: AudioContext;
  private master?: GainNode;
  private muted = false;

  constructor(private readonly createContext: () => AudioContext = () => new AudioContext()) {}

  async unlock(): Promise<void> {
    try {
      if (!this.context) {
        const context = this.createContext();
        const master = context.createGain();
        const limiter = context.createDynamicsCompressor();
        limiter.threshold.value = -12;
        limiter.ratio.value = 20;
        master.gain.value = this.muted ? 0 : 1;
        master.connect(limiter);
        limiter.connect(context.destination);
        this.context = context;
        this.master = master;
      }
      if (this.context.state === 'suspended') await this.context.resume();
    } catch {
      // Audio is optional when the browser cannot open an output device.
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.master) this.master.gain.value = muted ? 0 : 1;
  }

  play(spec: SfxSpec): void {
    const context = this.context;
    if (this.muted || !this.master || !context || context.state !== 'running') return;
    const valid = clampSfxSpec(spec);
    if (!valid) return;
    const { wave, freq, endFreq, duration, gain } = typeof valid === 'string' ? presets[valid] : valid;
    const now = context.currentTime;
    const voice = context.createGain();
    const oscillator = context.createOscillator();
    oscillator.type = wave;
    oscillator.frequency.setValueAtTime(freq, now);
    if (endFreq !== undefined) oscillator.frequency.exponentialRampToValueAtTime(endFreq, now + duration);
    voice.gain.setValueAtTime(0, now);
    const peak = Math.max(0.000001, gain);
    voice.gain.linearRampToValueAtTime(peak, now + Math.min(0.01, duration / 4));
    voice.gain.exponentialRampToValueAtTime(Math.min(0.0001, peak), now + duration);
    oscillator.connect(voice);
    voice.connect(this.master);
    oscillator.onended = () => {
      oscillator.disconnect();
      voice.disconnect();
    };
    oscillator.start(now);
    oscillator.stop(now + duration);
  }
}
