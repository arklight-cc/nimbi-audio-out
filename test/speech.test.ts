import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type FrameSource, type NimbiModule, type SpeechLine, type TtsClip, type TtsRequest } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { createSpeech, FRAME_BYTES, frameLevel, levelSource, Mixer, SpeechModule } from '../src/index.ts';

const flush = () => new Promise((r) => setImmediate(r));
/** n frames (20 ms each) of sound. */
const clip = (frames: number): TtsClip => ({ pcm48kStereo: Buffer.alloc(FRAME_BYTES * frames, 1), durationMs: frames * 20 });

/** A synthesizer whose sentences finish when the test says so. */
function slowSynth() {
  const pending = new Map<string, { resolve: (c: TtsClip) => void; reject: (e: Error) => void }>();
  const started: string[] = [];
  const synth = (l: SpeechLine) =>
    new Promise<TtsClip>((resolve, reject) => {
      started.push(l.text);
      pending.set(l.text, { resolve, reject });
    });
  const finish = async (text: string, frames = 2) => {
    pending.get(text)!.resolve(clip(frames));
    await flush();
  };
  const fail = async (text: string) => {
    pending.get(text)!.reject(new Error('engine down'));
    await flush();
  };
  return { synth, started, finish, fail };
}

/** Pulls frames until the mixer is empty. */
const playOut = (m: Mixer) => {
  while (m.nextFrame()) {}
};

describe('a take', () => {
  it('synthesizes at most two sentences at a time, and plays them in order', async () => {
    const m = new Mixer();
    const s = slowSynth();
    const speech = createSpeech(m, s.synth, () => {});
    const done: string[] = [];
    const take = speech.take({ onLineDone: () => done.push(take.lines.filter((l) => l.done).map((l) => l.text).join(',')) });
    void take.add({ text: 'a' });
    void take.add({ text: 'b' });
    const c = take.add({ text: 'c' }); // waits for a's synthesis
    expect(s.started).toEqual(['a', 'b']);
    expect(take.lines).toHaveLength(3); // counted already
    await s.finish('b'); // out of order: b waits for a
    expect(take.lines.map((l) => l.played)).toEqual([false, false, false]);
    await s.finish('a');
    await c;
    await take.add({ text: 'd' }); // b is done, so d starts at once
    expect(s.started).toEqual(['a', 'b', 'c', 'd']);
    expect(take.lines.map((l) => l.played)).toEqual([true, true, false, false]);
    expect(take.firstAudioAt).toBeGreaterThan(0);
    await s.finish('c');
    await s.finish('d');
    await take.settled();
    playOut(m);
    expect(done).toEqual(['a', 'a,b', 'a,b,c', 'a,b,c,d']);
  });

  it('a held take queues nothing until released', async () => {
    const m = new Mixer();
    const s = slowSynth();
    const take = createSpeech(m, s.synth, () => {}).take({ held: true });
    void take.add({ text: 'a' });
    await s.finish('a');
    expect(m.playing).toBe(false);
    expect(take.held).toBe(true);
    take.release();
    expect(take.held).toBe(false);
    expect(m.playing).toBe(true);
    expect(take.lines[0]!.played).toBe(true);
  });

  it('holds itself when canStart says no before the first sentence', async () => {
    const m = new Mixer();
    const s = slowSynth();
    let ok = false;
    const waits: number[] = [];
    const take = createSpeech(m, s.synth, () => {}).take({ canStart: () => ok, onWait: () => waits.push(1) });
    void take.add({ text: 'a' });
    await s.finish('a');
    expect(take.held).toBe(true);
    expect(waits).toEqual([1]);
    ok = true;
    take.release();
    expect(m.playing).toBe(true);
  });

  it('puts the pause before the sentence', async () => {
    const m = new Mixer();
    const s = slowSynth();
    const take = createSpeech(m, s.synth, () => {}).take();
    void take.add({ text: 'a', pauseMs: 100 });
    await s.finish('a', 2);
    expect(m.queuedMs).toBe(140);
  });

  it('a failed sentence is skipped and logged; a cancelled take stops synthesizing and is forgotten', async () => {
    const m = new Mixer();
    const s = slowSynth();
    const log: string[] = [];
    const speech = createSpeech(m, s.synth, (x) => log.push(x));
    const take = speech.take();
    void take.add({ text: 'a' });
    void take.add({ text: 'b' });
    await s.fail('a');
    await s.finish('b');
    expect(log).toEqual(['speech synthesis failed: engine down']);
    expect(take.lines.map((l) => l.played)).toEqual([false, true]);
    take.cancel();
    void take.add({ text: 'c' });
    expect(s.started).toEqual(['a', 'b']);
    playOut(m);
    expect(take.lines[1]!.done).toBe(false); // forgotten: the end of its sound is not counted
  });
});

describe('how loud for the mouth', () => {
  it('the RMS of a frame, the loudest of three, 0 once at the end', () => {
    const f = (v: number) => {
      const b = Buffer.alloc(8);
      for (let i = 0; i < 4; i++) b.writeInt16LE(v, i * 2);
      return b;
    };
    expect(frameLevel(f(16384))).toBeCloseTo(0.5);
    expect(frameLevel(f(0))).toBe(0);
    const frames = [f(0), f(16384), f(0), f(8192), null, null];
    const levels: number[] = [];
    const src = levelSource({ nextFrame: () => frames.shift() ?? null }, (l) => levels.push(l));
    for (let i = 0; i < 6; i++) src.nextFrame();
    expect(levels).toEqual([0, 0.5, 0]); // the first frame at once, then the loudest of the next three
  });
});

describe('the speech module', () => {
  it('without speech synthesis there is no speaking aloud, and the core still starts', async () => {
    const k = new Kernel({ config: {}, dataRoot: mkdtempSync(join(tmpdir(), 'speech-')) });
    k.add(new SpeechModule());
    await k.start();
    expect(k.services.has('speech')).toBe(false);
    expect(k.status()).toEqual([{ id: 'speech', state: 'running' }]);
    expect(k.logs.recent().some((r) => r.msg.startsWith('speaking aloud is off'))).toBe(true);
    await k.stop();
  });

  it('plays through the voice driver and synthesizes with the move and style', async () => {
    const reqs: TtsRequest[] = [];
    let output: FrameSource | null = null;
    const tts: NimbiModule = { id: 'tts', provides: ['tts'], start: async (ctx) => ctx.services.provide('tts', { name: 'fake', synth: async (r) => (reqs.push(r), clip(1)), listVoices: async () => [] }), stop: async () => {} };
    const voice: NimbiModule = {
      id: 'voice',
      provides: ['voice'],
      start: async (ctx) =>
        ctx.services.provide('voice', { channelId: null, ownerChannel: () => null, join: async () => false, leave: () => {}, setOutput: (s) => (output = s), calls: () => [] }),
      stop: async () => {},
    };
    const k = new Kernel({ config: {}, dataRoot: mkdtempSync(join(tmpdir(), 'speech-')) });
    k.add(new SpeechModule(), tts, voice);
    await k.start();
    const take = k.services.get('speech').take();
    await take.add({ text: 'hi', move: 'tease', style: { speed: 1.2 } });
    await take.settled();
    expect(reqs).toEqual([{ text: 'hi', move: 'tease', style: { speed: 1.2 } }]);
    const levels: number[] = [];
    k.bus.on('speech.level', (e) => void levels.push(e.level));
    expect(output!.nextFrame()).not.toBeNull();
    while (output!.nextFrame()) { /* to the end */ }
    expect(take.lines[0]!.done).toBe(true);
    expect(levels.length).toBeGreaterThan(1);
    expect(levels.at(-1)).toBe(0); // and 0 once it stops
    await k.stop();
  });

  it('say speaks a sentence as it is, -n times; tone plays a beep; stopping drops what is not played yet', async () => {
    const reqs: TtsRequest[] = [];
    let slow: (() => void) | null = null;
    const tts: NimbiModule = {
      id: 'tts',
      provides: ['tts'],
      start: async (ctx) =>
        ctx.services.provide('tts', {
          name: 'fake',
          synth: async (r) => {
            reqs.push(r);
            if (r.text === 'slow') await new Promise<void>((done) => (slow = done));
            return clip(1);
          },
          listVoices: async () => [],
        }),
      stop: async () => {},
    };
    const k = new Kernel({ config: {}, dataRoot: mkdtempSync(join(tmpdir(), 'speech-')) });
    const mod = new SpeechModule();
    k.add(mod, tts);
    await k.start();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    const owner = { permissions: new Set(['control'] as const) };
    expect(await k.commands.exec('say -n 3 hello there', owner, io)).toBe(0);
    expect(reqs.map((r) => r.text)).toEqual(['hello there', 'hello there', 'hello there']);
    expect(out.filter((l) => /^synthesis \d+ ms, sound 20 ms$/.test(l))).toHaveLength(3);
    playOut(mod.mixer);
    expect(await k.commands.exec('tone', owner, io)).toBe(0);
    expect(mod.mixer.playing).toBe(true);
    playOut(mod.mixer);
    const said = k.commands.exec('say slow', owner, io);
    await flush();
    k.services.get('speech').clear();
    slow!();
    expect(await said).toBe(0);
    expect(out.at(-1)).toBe('(stopped)');
    expect(mod.mixer.playing).toBe(false);
    expect(await k.commands.exec('say -n 0 x', owner, io)).toBe(1);
    await k.stop();
  });
});

describe('her sentences before they are heard', () => {
  it('tells each sentence as it is queued, with when it is due to start', async () => {
    const m = new Mixer();
    const s = slowSynth();
    let t = 1000;
    const queued: { bytes: number; startsAt: number }[] = [];
    const speech = createSpeech(m, s.synth, () => {}, () => t, { queued: (pcm, startsAt) => queued.push({ bytes: pcm.length, startsAt }) });
    const take = speech.take();
    void take.add({ text: 'a' });
    void take.add({ text: 'b' });
    await s.finish('a', 5); // 100 ms
    await s.finish('b', 3);
    await take.settled();
    expect(queued).toEqual([
      { bytes: FRAME_BYTES * 5, startsAt: 1000 },
      { bytes: FRAME_BYTES * 3, startsAt: 1100 }, // after a
    ]);
    t = 1040;
    m.nextFrame(); // 20 ms of a played
    await take.add({ text: 'c' });
    await s.finish('c', 1);
    await take.settled();
    expect(queued[2]!.startsAt).toBe(1040 + 80 + 60);
  });

  it('tells where queued sound stops playing', async () => {
    const m = new Mixer();
    const s = slowSynth();
    const t = 500;
    const cuts: number[] = [];
    const speech = createSpeech(m, s.synth, () => {}, () => t, { cut: (at) => cuts.push(at) });
    const take = speech.take();
    void take.add({ text: 'a' });
    void take.add({ text: 'b' });
    await s.finish('a', 5);
    await s.finish('b', 5);
    await take.settled();
    m.nextFrame();
    speech.finishCurrent(); // b dropped: from the end of a (80 ms left)
    expect(cuts).toEqual([580]);
    speech.finishCurrent(); // nothing after a: nothing to tell
    expect(cuts).toEqual([580]);
    speech.clear();
    expect(cuts).toEqual([580, 500]);
    speech.clear(); // already quiet
    expect(cuts).toEqual([580, 500]);
  });
});
