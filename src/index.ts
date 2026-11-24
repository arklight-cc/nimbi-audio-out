import type { ModuleCatalog } from '@arklight/nimbi-kernel';
import { SpeechModule } from './module.ts';

export * from './mixer.ts';
export * from './module.ts';

/** The modules this package offers to `nimbi run` (the kernel's [kernel] packages). */
export const nimbiModules: ModuleCatalog = {
  'speech': () => new SpeechModule(),
};
