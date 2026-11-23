import { describe, expect, it } from 'vitest';
import { FRAME_BYTES, Mixer } from '../src/index.ts';

const clip = (frames: number, value: number) => {
  const b = Buffer.alloc(FRAME_BYTES * frames);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(value, i);
  return b;
};
const level = (f: Buffer, at = 0) => f.readInt16LE(at);

describe('playback queue', () => {
  it('plays sentences in order and joins partial tails with the next sentence or silence', () => {
    const m = new Mixer();
    expect(m.nextFrame()).toBeNull();
    m.push(Buffer.concat([clip(1, 100), clip(1, 100).subarray(0, 1000)]));
    m.push(clip(1, 200));
    const done: number[] = [];
    m.onClipDone = (id) => done.push(id);

    expect(level(m.nextFrame()!)).toBe(100);
    const second = m.nextFrame()!; // the first clip's last 1000 bytes + the head of the second
    expect(level(second, 0)).toBe(100);
    expect(level(second, 1000)).toBe(200);
    const third = m.nextFrame()!; // the rest of the second + silence
    expect(level(third, 0)).toBe(200);
    expect(level(third, FRAME_BYTES - 2)).toBe(0);
    expect(done).toEqual([1, 2]);
    expect(m.playing).toBe(false);
    expect(m.nextFrame()).toBeNull();
  });

  it('ducks smoothly over the given time and restores smoothly', () => {
    const m = new Mixer();
    m.push(clip(40, 10000));
    expect(level(m.nextFrame()!)).toBe(10000);
    m.duck(-12, 20); // to about 0.25x within 20 ms (one frame)
    const ramp = m.nextFrame()!;
    expect(level(ramp, 0)).toBe(10000); // the head of the frame is still at full volume
    expect(level(ramp, FRAME_BYTES - 4)).toBeLessThan(2700); // lowered by the end
    expect(level(m.nextFrame()!)).toBe(Math.round(10000 * 10 ** (-12 / 20)));
    expect(m.currentGain).toBeCloseTo(0.251, 2);

    m.restore(100); // back over 5 frames
    const levels = Array.from({ length: 6 }, () => level(m.nextFrame()!, FRAME_BYTES - 4));
    for (let i = 1; i < 5; i++) expect(levels[i]!).toBeGreaterThan(levels[i - 1]!);
    expect(levels[5]).toBe(10000);
  });

  it('restoring during silence makes the next sentence start at normal volume', () => {
    const m = new Mixer();
    m.duck(-12, 20);
    m.nextFrame();
    m.restore(40);
    m.nextFrame();
    m.nextFrame();
    m.push(clip(1, 5000));
    expect(level(m.nextFrame()!)).toBe(5000);
  });

  it('clearing drops everything queued', () => {
    const m = new Mixer();
    m.push(clip(10, 1));
    m.push(clip(10, 2));
    m.nextFrame();
    expect(m.queuedMs).toBe(380);
    m.clear();
    expect(m.playing).toBe(false);
    expect(m.nextFrame()).toBeNull();
  });

  it('finishCurrent plays the current sentence to the end and drops the rest', () => {
    const m = new Mixer();
    m.push(clip(3, 1));
    m.push(clip(3, 2));
    m.push(clip(3, 3));
    m.nextFrame();
    m.finishCurrent();
    expect(m.queuedMs).toBe(40);
    expect(level(m.nextFrame()!)).toBe(1);
    expect(level(m.nextFrame()!)).toBe(1);
    expect(m.nextFrame()).toBeNull();
  });
});
