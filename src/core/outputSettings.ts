import type { ProjectSettings } from './types';

type OutputPolicy = {
  [K in keyof ProjectSettings]-?: ((settings: ProjectSettings) => ProjectSettings[K]) | null;
};

/** Which persisted settings affect the rendered frame or the encoded file. */
export const OUTPUT_SETTINGS = {
  // The aspect preset is an editor choice. The resolved canvas dimensions drive output.
  aspect: null,
  width: (s) => s.width,
  height: (s) => s.height,
  fps: (s) => s.fps,
  fpsSet: (s) => s.fpsSet === true,
  background(s) {
    return {
      mode: s.background.mode,
      color: s.background.color,
    } satisfies Required<ProjectSettings['background']>;
  },
} satisfies OutputPolicy;

export function outputDimensions(settings: ProjectSettings): [number, number] {
  return [OUTPUT_SETTINGS.width(settings), OUTPUT_SETTINGS.height(settings)];
}
