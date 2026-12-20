/** The mixer works in 48 kHz, stereo, 16-bit (what Discord takes), 20 ms per frame. */
export const RATE = 48_000;
export const CHANNELS = 2;
export const FRAME_MS = 20;
export const FRAME_SAMPLES = (RATE * FRAME_MS) / 1000; // 960
export const FRAME_BYTES = FRAME_SAMPLES * CHANNELS * 2; // 3840

export const bytesToMs = (bytes: number) => (bytes / (RATE * CHANNELS * 2)) * 1000;
const dbToGain = (db: number) => 10 ** (db / 20);

type Clip = { id: number; pcm: Buffer; offset: number };

/**
 * The playback queue. Holds sentences (clips) in order and hands out 20 ms at a time.
 * Ducking, restoring, stopping and "finish the current sentence only" take effect from the next frame.
 */
export class Mixer {
  private clips: Clip[] = [];
  private nextId = 1;
  private gain = 1;
  private target = 1;
  private step = 0; // gain change per frame
  /** Called once when the first frame with sound is pulled. */
  onFirstAudioPulled: (() => void) | null = null;
  /** Called when a sentence's first frame is pulled (sent out). */
  onClipStart: ((id: number) => void) | null = null;
  /** Called when a sentence has been played to the end. */
  onClipDone: ((id: number) => void) | null = null;

  /** Adds a sentence. Returns its id. */
  push(pcm48kStereo: Buffer): number {
    const id = this.nextId++;
    if (pcm48kStereo.length > 0) this.clips.push({ id, pcm: pcm48kStereo, offset: 0 });
    return id;
  }

  /** Whether anything is queued (sound is playing). */
  get playing(): boolean {
    return this.clips.length > 0;
  }

  get queuedMs(): number {
    return bytesToMs(this.clips.reduce((n, c) => n + c.pcm.length - c.offset, 0));
  }

  /** What is left of the sentence playing now (0 when nothing is queued). */
  get currentLeftMs(): number {
    const c = this.clips[0];
    return c ? bytesToMs(c.pcm.length - c.offset) : 0;
  }

  /** The current gain (1 is normal). */
  get currentGain(): number {
    return this.gain;
  }

  /** Lowers the volume. db is negative (e.g. -12). Ramps smoothly over rampMs. */
  duck(db: number, rampMs: number): void {
    this.setTarget(dbToGain(db), rampMs);
  }

  /** Brings the volume back to normal. */
  restore(rampMs: number): void {
    this.setTarget(1, rampMs);
  }

  /** Stops now and drops everything queued. */
  clear(): void {
    this.clips = [];
  }

  /** Finishes the sentence being played and drops the ones after it. */
  finishCurrent(): void {
    this.clips.length = Math.min(this.clips.length, 1);
  }

  /** The next 20 ms, or null when nothing is queued (the caller sends silence). Short tails are padded with silence. */
  nextFrame(): Buffer | null {
    if (this.clips.length === 0) {
      this.advanceGain(); // the gain ramp keeps moving during silence
      return null;
    }
    const out = Buffer.alloc(FRAME_BYTES);
    let filled = 0;
    while (filled < FRAME_BYTES && this.clips.length > 0) {
      const clip = this.clips[0]!;
      if (clip.offset === 0) this.onClipStart?.(clip.id);
      const n = Math.min(clip.pcm.length - clip.offset, FRAME_BYTES - filled);
      clip.pcm.copy(out, filled, clip.offset, clip.offset + n);
      clip.offset += n;
      filled += n;
      if (clip.offset >= clip.pcm.length) {
        this.clips.shift();
        this.onClipDone?.(clip.id);
      }
    }
    this.applyGain(out);
    const cb = this.onFirstAudioPulled;
    if (cb) {
      this.onFirstAudioPulled = null;
      cb();
    }
    return out;
  }

  private setTarget(gain: number, rampMs: number): void {
    this.target = gain;
    const frames = Math.max(1, Math.round(rampMs / FRAME_MS));
    this.step = Math.abs(gain - this.gain) / frames;
  }

  private advanceGain(): number {
    const from = this.gain;
    if (this.gain < this.target) this.gain = Math.min(this.target, this.gain + this.step);
    else if (this.gain > this.target) this.gain = Math.max(this.target, this.gain - this.step);
    return from;
  }

  /** Changes the gain smoothly within a frame too (a step would click). */
  private applyGain(frame: Buffer): void {
    const from = this.advanceGain();
    const to = this.gain;
    if (from === 1 && to === 1) return;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const g = from + ((to - from) * i) / FRAME_SAMPLES;
      for (let c = 0; c < CHANNELS; c++) {
        const at = (i * CHANNELS + c) * 2;
        frame.writeInt16LE(Math.round(frame.readInt16LE(at) * g), at);
      }
    }
  }
}
