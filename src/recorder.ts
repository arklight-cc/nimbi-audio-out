import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHANNELS, RATE } from './mixer.ts';

/** The recording's rate: the owner's voice arrives at 16 kHz, so hers is brought down to it. */
export const REC_RATE = 16_000;

/**
 * Records a call as two channels on one clock, for measuring turn-taking: the owner's voice on the left, hers
 * (what the voice driver was given) on the right. Each piece is put where it happened (its time from the start),
 * so the silences between packets stay silences. Kept in memory, written as a 16-bit stereo WAV on stop.
 */
export class CallRecorder {
  private readonly ch: [Int16Array, Int16Array];
  private len = 0;

  constructor(
    readonly startedAt: number,
    readonly maxSec = 30 * 60,
  ) {
    this.ch = [new Int16Array(maxSec * REC_RATE), new Int16Array(maxSec * REC_RATE)];
  }

  /** Seconds recorded so far. */
  get seconds(): number {
    return this.len / REC_RATE;
  }

  /** Whether it is full (the rest is not kept). */
  get full(): boolean {
    return this.len >= this.ch[0].length;
  }

  private put(c: 0 | 1, samples: ArrayLike<number>, at: number): void {
    const start = Math.round(((at - this.startedAt) / 1000) * REC_RATE);
    if (start < 0) return;
    const dst = this.ch[c];
    const n = Math.min(samples.length, dst.length - start);
    for (let i = 0; i < n; i++) {
      const v = Math.max(-1, Math.min(1, samples[i]!));
      dst[start + i] = Math.round(v * 32767);
    }
    if (n > 0) this.len = Math.max(this.len, start + n);
  }

  /** The owner's voice: 16 kHz mono, -1..1; at: performance.now() when it arrived. */
  owner(samples: Float32Array, at: number): void {
    this.put(0, samples, at);
  }

  /** Her voice: one frame as the driver plays it (48 kHz stereo 16-bit); at: when it was taken. */
  her(frame: Buffer | Float32Array, at: number): void {
    this.put(1, frame instanceof Float32Array ? frame : toMono16k(frame), at);
  }

  /** The recording as a WAV file (16 kHz, 16-bit, stereo). */
  wav(): Buffer {
    const n = this.len;
    const b = Buffer.alloc(44 + n * 4);
    b.write('RIFF', 0);
    b.writeUInt32LE(36 + n * 4, 4);
    b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(2, 22);
    b.writeUInt32LE(REC_RATE, 24);
    b.writeUInt32LE(REC_RATE * 4, 28);
    b.writeUInt16LE(4, 32);
    b.writeUInt16LE(16, 34);
    b.write('data', 36);
    b.writeUInt32LE(n * 4, 40);
    for (let i = 0; i < n; i++) {
      b.writeInt16LE(this.ch[0][i]!, 44 + i * 4);
      b.writeInt16LE(this.ch[1][i]!, 46 + i * 4);
    }
    return b;
  }

  /** Writes it into dir (made when missing) as call-<date>-<time>.wav; returns the path. */
  save(dir: string, now = new Date()): string {
    mkdirSync(dir, { recursive: true });
    const p = (v: number) => String(v).padStart(2, '0');
    const name = `call-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.wav`;
    const path = join(dir, name);
    writeFileSync(path, this.wav());
    return path;
  }
}

/** A frame in the mixer's format (48 kHz stereo 16-bit) as 16 kHz mono in -1..1 (averaged, no filter). */
export function toMono16k(frame: Buffer): Float32Array {
  const step = RATE / REC_RATE;
  const frames = frame.length / (CHANNELS * 2);
  const out = new Float32Array(Math.floor(frames / step));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let k = 0; k < step; k++) for (let c = 0; c < CHANNELS; c++) sum += frame.readInt16LE(((i * step + k) * CHANNELS + c) * 2);
    out[i] = sum / (step * CHANNELS * 32768);
  }
  return out;
}
