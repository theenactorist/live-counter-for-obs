// T8: starting a session from a preset, shared by the Presets tab and the
// Live tab's before-a-count board, so both start it the same way.
import type { Preset } from '../engine/types.js';
import type { SessionConfig } from '../engine/counter.js';
import type { SessionController } from './controller.js';

export function presetSessionConfig(preset: Preset): SessionConfig {
  return {
    startValue: preset.startValue,
    finishValue: preset.finishValue,
    mode: preset.mode,
    intervalSeconds: preset.intervalSeconds,
    completion: preset.completion,
    presetId: preset.id,
  };
}

export function startPresetSession(controller: SessionController, preset: Preset): void {
  controller.startSession(presetSessionConfig(preset), preset.style, preset.template, preset.animation);
}
