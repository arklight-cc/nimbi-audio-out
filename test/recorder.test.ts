import { describe, expect, it } from 'vitest';
import { CallRecorder, REC_RATE } from '../src/recorder.ts';

describe('call recording', () => {
  it('puts each voice where it happened on its own channel', () => {
    const r = new CallRecorder(1000, 2);
    r.owner(new Float32Array(160).fill(0.5), 1000 + 100); // 100 ms in
    const frame = Buffer.alloc(960 * 4);
    for (let i = 0; i < 960 * 2; i++) frame.writeInt16LE(16384, i * 2); // 20 ms of 0.5, 48 kHz stereo
    r.her(frame, 1000 + 500);
    expect(r.seconds).toBeCloseTo(0.52, 2);
    const w = r.wav();
    const at = (s: number, c: number) => w.readInt16LE(44 + (Math.round(s * REC_RATE) * 2 + c) * 2);
    expect(at(0.105, 0)).toBe(16384);
    expect(at(0.105, 1)).toBe(0);
    expect(at(0.51, 1)).toBe(16384);
    expect(at(0.3, 0)).toBe(0);
    expect(w.readUInt32LE(24)).toBe(16000);
  });
  it('stops keeping sound when full', () => {
    const r = new CallRecorder(0, 1);
    r.owner(new Float32Array(32000).fill(0.1), 0);
    expect(r.full).toBe(true);
    expect(r.seconds).toBe(1);
  });
});
