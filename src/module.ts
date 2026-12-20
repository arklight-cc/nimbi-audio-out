import type { FrameSource, ModuleContext, NimbiModule, SpeechLine, SpeechLineState, SpeechService, SpeechTake, SpeechTakeOptions, TtsClip, TtsService } from '@arklight/nimbi-kernel';
import { join } from 'node:path';
import { CHANNELS, Mixer, RATE } from './mixer.ts';
import { CallRecorder, toMono16k } from './recorder.ts';

/** Silence in the mixer's format. */
export const silence = (ms: number) => Buffer.alloc(Math.round((RATE * ms) / 1000) * CHANNELS * 2);

type Line = SpeechLineState & { line: SpeechLine };

/**
 * One reply being said. Sentences are synthesized ahead (at most lookahead ahead of the next one added)
 * and put into the playback queue in order, or held until release().
 */
export class Take implements SpeechTake {
  private readonly ls: Line[] = [];
  private readonly synths: Promise<void>[] = [];
  private chain: Promise<void> = Promise.resolve();
  private heldPcm: { l: Line; pcm: Buffer }[] | null;
  private cancelled = false;
  firstAudioAt = 0;
  firstSynthMs = 0;
  firstSentAt = 0;

  constructor(
    private readonly synth: (line: SpeechLine) => Promise<TtsClip | null>,
    private readonly play: (pcm: Buffer, take: Take, line: Line) => void,
    private readonly opts: SpeechTakeOptions,
    private readonly now: () => number,
    private readonly forget: (take: Take) => void = () => {},
  ) {
    this.heldPcm = opts.held ? [] : null;
  }

  get lines(): readonly SpeechLineState[] {
    return this.ls;
  }

  get held(): boolean {
    return this.heldPcm !== null;
  }

  async add(line: SpeechLine): Promise<void> {
    const l: Line = { text: line.text, played: false, done: false, line };
    this.ls.push(l);
    // do not synthesize too far ahead (less waste when she is stopped)
    const wait = this.synths[this.ls.length - 1 - (this.opts.lookahead ?? 2)];
    if (wait) await wait;
    if (this.cancelled) return;
    const t0 = this.now();
    const first = this.ls.length === 1;
    const clip = this.synth(line).then((c) => {
      if (first) this.firstSynthMs = Math.round(this.now() - t0);
      return c;
    });
    // synthesis starts now; sentences go into the queue in order
    this.chain = this.chain.then(async () => {
      const c = await clip;
      if (!c || this.cancelled) return;
      if (!this.heldPcm && !this.firstAudioAt && this.opts.canStart && !this.opts.canStart()) {
        this.heldPcm = [];
        this.opts.onWait?.();
      }
      const pcm = line.pauseMs ? Buffer.concat([silence(line.pauseMs), c.pcm48kStereo]) : c.pcm48kStereo;
      if (this.heldPcm) this.heldPcm.push({ l, pcm });
      else this.queue(l, pcm);
    });
    this.synths.push(clip.then(() => {}));
  }

  settled(): Promise<void> {
    return this.chain;
  }

  release(): void {
    const held = this.heldPcm ?? [];
    this.heldPcm = null;
    for (const h of held) this.queue(h.l, h.pcm);
  }

  cancel(): void {
    this.cancelled = true;
    this.forget(this);
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  /** The mixer finished a sentence of this take. */
  lineDone(l: Line): void {
    l.done = true;
    this.opts.onLineDone?.();
  }

  private queue(l: Line, pcm: Buffer): void {
    l.played = true;
    this.play(pcm, this, l);
    if (!this.firstAudioAt) {
      this.firstAudioAt = this.now();
      this.opts.onFirstAudio?.();
    }
  }
}

/** The RMS of a 16-bit frame, 0 to 1. */
export function frameLevel(frame: Buffer): number {
  let sum = 0;
  const n = frame.length >> 1;
  for (let i = 0; i < n; i++) {
    const v = frame.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return n ? Math.sqrt(sum / n) : 0;
}

/**
 * The mixer as the voice driver's source, telling how loud it is: at the first frame of a sound, then the loudest
 * of every `every` frames (60 ms), and 0 once when the sound stops.
 */
export function levelSource(mixer: FrameSource, onLevel: (level: number) => void, every = 3): FrameSource {
  let n = 0;
  let peak = 0;
  let sounding = false;
  return {
    nextFrame: () => {
      const f = mixer.nextFrame();
      if (!f) {
        if (sounding) onLevel(0);
        sounding = false;
        n = 0;
        peak = 0;
        return f;
      }
      peak = Math.max(peak, frameLevel(f));
      // the first frame of a sound at once (the mouth opens with it), then every few
      if (!sounding || ++n >= every) {
        sounding = true;
        onLevel(Math.round(peak * 1000) / 1000);
        n = 0;
        peak = 0;
      }
      return f;
    },
  };
}

/** What createSpeech tells as sound goes into the queue and is dropped from it (the module sends them as speech.queued and speech.cut). */
export type SpeechWatch = {
  /** A sentence went into the queue: its sound, and when it is due to start (now plus what is queued ahead). */
  queued?: (pcm48kStereo: Buffer, startsAt: number) => void;
  /** Queued sound from at on will not play. */
  cut?: (at: number) => void;
};

/** The speech service over a mixer and a synthesizer; the module wires it to tts and voice. */
export function createSpeech(mixer: Mixer, synth: (line: SpeechLine) => Promise<TtsClip>, log: (msg: string) => void, now: () => number = () => performance.now(), watch: SpeechWatch = {}): SpeechService {
  const byClip = new Map<number, { take: Take; line: Line }>();
  mixer.onClipStart = (id) => {
    const hit = byClip.get(id);
    if (hit && !hit.take.firstSentAt) hit.take.firstSentAt = now();
  };
  mixer.onClipDone = (id) => {
    const hit = byClip.get(id);
    if (!hit) return;
    byClip.delete(id);
    hit.take.lineDone(hit.line);
  };
  const safeSynth = (line: SpeechLine) =>
    synth(line).catch((e: unknown) => {
      log(`speech synthesis failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    });
  const play = (pcm: Buffer, take: Take, line: Line) => {
    const startsAt = now() + mixer.queuedMs;
    byClip.set(mixer.push(pcm), { take, line });
    watch.queued?.(pcm, startsAt);
  };
  return {
    get playing() {
      return mixer.playing;
    },
    take: (opts = {}) =>
      new Take(safeSynth, play, opts, now, (take) => {
        for (const [id, h] of byClip) if (h.take === take) byClip.delete(id);
      }),
    duck: (db, rampMs) => mixer.duck(db, rampMs),
    restore: (rampMs) => mixer.restore(rampMs),
    finishCurrent: () => {
      const dropping = mixer.queuedMs > mixer.currentLeftMs;
      const at = now() + mixer.currentLeftMs;
      mixer.finishCurrent();
      if (dropping) watch.cut?.(at);
    },
    clear: () => {
      const dropping = mixer.playing;
      mixer.clear();
      byClip.clear();
      if (dropping) watch.cut?.(now());
    },
  };
}

/**
 * The mouth: provides `speech`. Sentences go through tts into the mixer, and the mixer is what the voice
 * driver plays. It decides nothing about what to say or when to stop.
 */
export class SpeechModule implements NimbiModule {
  readonly id = 'speech';
  readonly provides = ['speech'];
  // without speech synthesis (none set, as in a new character) there is no speaking aloud: the module provides
  // nothing and the rest runs without it (a character to text with)
  readonly wants = ['tts', 'voice'];
  readonly mixer = new Mixer();

  async start(ctx: ModuleContext): Promise<void> {
    if (!ctx.services.has('tts')) {
      ctx.log.warn('speaking aloud is off: no speech synthesis (set tts in the config)');
      return;
    }
    const tts: TtsService = ctx.services.get('tts');
    const synth = (l: SpeechLine) => tts.synth({ text: l.text, move: l.move, style: l.style });
    // her sentences before they are heard, for listeners that work ahead (a motion model)
    const watch: SpeechWatch = {
      queued: (pcm, startsAt) => {
        const samples = toMono16k(pcm);
        ctx.bus.emit('speech.queued', { samples, startsAt, durationMs: (samples.length / 16_000) * 1000 });
      },
      cut: (at) => ctx.bus.emit('speech.cut', { at }),
    };
    const speech = createSpeech(this.mixer, synth, (m) => ctx.log.warn(m), undefined, watch);
    // what say is still synthesizing is not played once everything was stopped
    let cleared = 0;
    const service: SpeechService = {
      get playing() {
        return speech.playing;
      },
      take: (o) => speech.take(o),
      duck: (db, ms) => speech.duck(db, ms),
      restore: (ms) => speech.restore(ms),
      finishCurrent: () => speech.finishCurrent(),
      clear: () => {
        cleared++;
        speech.clear();
      },
    };
    ctx.services.provide('speech', service);
    // what the voice driver plays, with how loud it is for a body's mouth (speech.level)
    const level = levelSource(this.mixer, (level) => ctx.bus.emit('speech.level', { level }));
    // her voice as it goes out (speech.audio, for turn-taking models), and a call recording when on
    let rec: CallRecorder | null = null;
    const out: FrameSource = {
      nextFrame: () => {
        const f = level.nextFrame();
        if (f) {
          const at = performance.now();
          const mono = toMono16k(f);
          ctx.bus.emit('speech.audio', { samples: mono, at });
          if (rec && !rec.full) rec.her(mono, at);
        }
        return f;
      },
    };
    ctx.bus.on('voice.audio', ({ samples, at }) => {
      if (rec && !rec.full) rec.owner(samples, at);
    });
    const recDir = join(ctx.dataDir, 'recordings');
    const finish = () => {
      if (!rec) return '';
      const r = rec;
      rec = null;
      const path = r.save(recDir);
      ctx.log.info(`call recording saved (${Math.round(r.seconds)} s): ${path}`);
      return path;
    };
    ctx.bus.on('voice.left', () => void finish());
    if (ctx.services.has('voice')) ctx.services.get('voice').setOutput(out);
    else ctx.log.info('speech: no voice driver, nothing is heard');

    ctx.commands.register({
      name: 'say',
      usage: 'say [-n <times>] <text>',
      summary: 'say a sentence as it is (-n: again and again, to compare the jitter)',
      permission: 'control',
      options: [{ name: 'times', short: 'n', value: true, summary: 'how many times (default 1, at most 10)' }],
      run: async ({ args, opts, out }) => {
        const text = args.join(' ').trim();
        if (!text) throw new Error('wants something to say');
        const n = opts.times === undefined ? 1 : Number(opts.times);
        if (!Number.isInteger(n) || n < 1 || n > 10) throw new Error(`-n wants a whole number from 1 to 10, got "${String(opts.times)}"`);
        const epoch = cleared;
        for (let i = 0; i < n; i++) {
          const t0 = performance.now();
          const clip = await tts.synth({ text });
          if (epoch !== cleared) return void out('(stopped)');
          const startsAt = performance.now() + this.mixer.queuedMs;
          this.mixer.push(clip.pcm48kStereo);
          watch.queued?.(clip.pcm48kStereo, startsAt);
          out(`synthesis ${Math.round(performance.now() - t0)} ms, sound ${Math.round(clip.durationMs)} ms`);
        }
      },
    });
    ctx.commands.register({
      name: 'rec',
      usage: 'rec start|stop|status',
      summary: 'record the call: the owner on the left, her on the right (for measuring turn-taking; saved in the data folder)',
      permission: 'control',
      run: ({ args, out }) => {
        const what = args[0] ?? 'status';
        if (what === 'start') {
          if (rec) return void out(`already recording (${Math.round(rec.seconds)} s)`);
          rec = new CallRecorder(performance.now());
          ctx.log.info('call recording started');
          out(`recording; stops at "rec stop", when she leaves the call, or after ${rec.maxSec / 60} minutes`);
        } else if (what === 'stop') {
          if (!rec) return void out('not recording');
          out(`saved: ${finish()}`);
        } else if (what === 'status') {
          out(rec ? `recording, ${Math.round(rec.seconds)} s${rec.full ? ' (full: rec stop to save)' : ''}` : 'not recording');
        } else throw new Error(`rec wants start, stop or status, got "${what}"`);
      },
    });
    ctx.commands.register({
      name: 'tone',
      summary: 'play a check beep (is the sound getting through?)',
      permission: 'control',
      run: ({ out }) => {
        this.mixer.push(beepPcm(1500));
        out('playing a check beep');
      },
    });
  }

  async stop(): Promise<void> {
    this.mixer.clear();
  }
}

/** A check beep: 660 Hz, 200 ms on and 300 ms off, with soft edges (no clicks). 48 kHz stereo. */
export function beepPcm(totalMs: number, hz = 660): Buffer {
  const samples = Math.round((RATE * totalMs) / 1000);
  const buf = Buffer.alloc(samples * CHANNELS * 2);
  for (let i = 0; i < samples; i++) {
    const tMs = (i / RATE) * 1000;
    const on = tMs % 500 < 200;
    const edge = Math.min(tMs % 500, 200 - (tMs % 500)) / 10;
    const amp = on ? 6000 * Math.max(0, Math.min(1, edge)) : 0;
    const v = Math.round(Math.sin((2 * Math.PI * hz * i) / RATE) * amp);
    buf.writeInt16LE(v, i * 4);
    buf.writeInt16LE(v, i * 4 + 2);
  }
  return buf;
}
