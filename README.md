# nimbi-audio-out

The mouth: the `speech` module. Sentences go through `tts` and are played in order, synthesized at most two at a time, held until released when asked, with pauses before them. The mixer (48 kHz stereo, 20 ms at a time, ducking and stopping) is what the `voice` driver plays. It decides nothing about what to say or when to stop.

A module of nimbi. It depends only on the kernel (`@arklight/nimbi-kernel`).

```
pnpm install
pnpm test
```
