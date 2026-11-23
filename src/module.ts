import type { ModuleContext, NimbiModule, SpeechLine, SpeechLineState, SpeechService, SpeechTake, SpeechTakeOptions, TtsClip, TtsService } from '@arklight/nimbi-kernel';
import { CHANNELS, Mixer, RATE } from './mixer.ts';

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
    const clip = this.synth(line);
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

/** The speech service over a mixer and a synthesizer; the module wires it to tts and voice. */
export function createSpeech(mixer: Mixer, synth: (line: SpeechLine) => Promise<TtsClip>, log: (msg: string) => void, now: () => number = () => performance.now()): SpeechService {
  const byClip = new Map<number, { take: Take; line: Line }>();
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
    byClip.set(mixer.push(pcm), { take, line });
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
    finishCurrent: () => mixer.finishCurrent(),
    clear: () => {
      mixer.clear();
      byClip.clear();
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
  readonly needs = ['tts'];
  readonly wants = ['voice'];
  readonly mixer = new Mixer();

  async start(ctx: ModuleContext): Promise<void> {
    const tts: TtsService = ctx.services.get('tts');
    const synth = (l: SpeechLine) => tts.synth({ text: l.text, move: l.move, style: l.style });
    ctx.services.provide('speech', createSpeech(this.mixer, synth, (m) => ctx.log.warn(m)));
    if (ctx.services.has('voice')) ctx.services.get('voice').setOutput(this.mixer);
    else ctx.log.info('speech: no voice driver, nothing is heard');
  }

  async stop(): Promise<void> {
    this.mixer.clear();
  }
}
