# nimbi-audio-out

The mouth: the `speech` module. Sentences go through `tts` and are played in order, synthesized at most two at a time, held until released when asked, with pauses before them. The mixer (48 kHz stereo, 20 ms at a time, ducking and stopping) is what the `voice` driver plays. It decides nothing about what to say or when to stop.

A module of nimbi. It depends only on the kernel (`@arklight/nimbi-kernel`).

```
pnpm install
pnpm test
```

## License

nimbi-audio-out is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General
Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option)
any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the
implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE).

If you run a changed version for others to use over a network (a bot, a service), you must offer them its source
(the license's section 13).
