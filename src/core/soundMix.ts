import type { Sound } from './types';

type MixFields = { [K in keyof Sound]-?: ((clip: Sound) => Sound[K]) | null };

/** How persisted sound settings enter the common preview/export mixer. */
export const SOUND_MIX = {
  volume: (clip) => clip.volume,
  muted: (clip) => clip.muted,
  fadeIn: (clip) => clip.fadeIn,
  fadeOut: (clip) => clip.fadeOut,
  duck: (clip) => clip.duck ?? 0,
  guide: (clip) => clip.guide,
  // soundAssetId validates the processed asset against the key.
  audioAssetId: null,
  audioKey: null,
  // Applied to the derived PCM before it enters the mixer.
  denoise: null,
  enhance: null,
  keepPitch: null,
  voice: null,
} satisfies MixFields;
