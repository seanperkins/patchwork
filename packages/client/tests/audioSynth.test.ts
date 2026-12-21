import { expect, it, vi } from 'vitest';
import { SFX_PRESETS } from '@patchwork/shared';
import { AudioSynth } from '../src/engine/audioSynth';

function audioFixture() {
  const destination = {};
  const limiter = { connect: vi.fn(), threshold: { value: 0 }, ratio: { value: 0 } };
  const master = { connect: vi.fn(), gain: { value: 1 } };
  const voice = {
    connect: vi.fn(),
    gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
  };
  const oscillator = {
    type: 'sine',
    connect: vi.fn(), start: vi.fn(), stop: vi.fn(),
    frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
  };
  const context = {
    destination, currentTime: 5, state: 'running', resume: vi.fn(),
    createDynamicsCompressor: () => limiter,
    createGain: vi.fn().mockReturnValueOnce(master).mockReturnValue(voice),
    createOscillator: vi.fn(() => oscillator),
  };
  return { destination, limiter, master, voice, oscillator, context, synth: new AudioSynth(() => context as unknown as AudioContext) };
}

it('routes a clamped voice through the master compressor', async () => {
  const { synth, context, oscillator, voice, master, limiter, destination } = audioFixture();
  const spec = { wave: 'sine', freq: 99999, endFreq: 1, duration: 60, gain: 1000 } as const;
  synth.play(spec);
  expect(context.createOscillator).not.toHaveBeenCalled();
  await synth.unlock();
  synth.play(spec);
  expect(oscillator.frequency.setValueAtTime).toHaveBeenCalledWith(6000, 5);
  expect(oscillator.frequency.exponentialRampToValueAtTime).toHaveBeenCalledWith(30, 6.5);
  expect(voice.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.25, 5.01);
  expect(oscillator.stop).toHaveBeenCalledWith(6.5);
  expect(oscillator.connect).toHaveBeenCalledWith(voice);
  expect(voice.connect).toHaveBeenCalledWith(master);
  expect(master.connect).toHaveBeenCalledWith(limiter);
  expect(limiter.connect).toHaveBeenCalledWith(destination);
});

it('silences current and new sounds while muted and supports all ten presets', async () => {
  const { synth, context, oscillator, master } = audioFixture();
  await synth.unlock();
  synth.setMuted(true);
  synth.play('boing');
  expect(master.gain.value).toBe(0);
  expect(context.createOscillator).not.toHaveBeenCalled();
  synth.setMuted(false);
  const tones = SFX_PRESETS.map((preset) => {
    synth.play(preset);
    return oscillator.frequency.setValueAtTime.mock.lastCall?.[0];
  });
  expect(new Set(tones).size).toBe(10);
  expect(master.gain.value).toBe(1);
});

it('keeps the exponential gain target positive at Float32 precision', async () => {
  const { synth, voice } = audioFixture();
  await synth.unlock();
  synth.play({ wave: 'sine', freq: 440, duration: 0.1, gain: 1e-60 });
  const [target] = voice.gain.exponentialRampToValueAtTime.mock.lastCall!;
  expect(Math.fround(target)).toBeGreaterThan(0);
});
