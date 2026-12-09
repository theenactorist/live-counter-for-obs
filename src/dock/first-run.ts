// T10: first-time setup (canvas page "OBS panel", row "First-time setup",
// approved by Olumide 9 Dec). The rules and data here have no DOM, so the
// unit tests load them under Node; the screens are in views/first-run.ts.
//
// When it shows by itself: the first time the panel connects to OBS with no
// presets saved and no count ever started, unless it was skipped or finished
// before. Status can always run it again.
import type { AnimationConfig, CompletionConfig, Mode, OverlayLook, Preset, StyleConfig } from '../engine/types.js';
import { PRESET_SCHEMA_VERSION, isValidCountValue, MAX_VALUE } from '../engine/types.js';
import { LOOK_TYPE } from '../shared/overlay-looks.js';

/** `"skipped"` or `"done"` once the operator has left setup; absent before. An `lc.*` key, so Reset everything clears it. */
export const FIRST_RUN_KEY = 'lc.firstRun.v1';
/** The same key Live reads for its LAST USED label (live.ts). */
export const LAST_PRESET_KEY = 'lc.lastPreset.v1';
/** Where a session (or the tombstone left when one ends) is kept; present once any count has started. */
export const SESSION_KEY = 'lc.session.v1';

export type FirstRunState = 'skipped' | 'done';

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readFirstRunState(store: KeyValueStore): FirstRunState | null {
  try {
    const raw = store.getItem(FIRST_RUN_KEY);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    return value === 'skipped' || value === 'done' ? value : null;
  } catch {
    return null;
  }
}

export function saveFirstRunState(store: KeyValueStore, state: FirstRunState): void {
  try {
    store.setItem(FIRST_RUN_KEY, JSON.stringify(state));
  } catch {
    // A full or blocked store means setup may offer itself once more.
  }
}

export interface FirstRunFacts {
  state: FirstRunState | null;
  presetCount: number;
  /** A session is running or restored now. */
  hasSession: boolean;
  /** This computer has kept a session record (a count started at some point) or a last used preset. */
  hasCountHistory: boolean;
}

/** Whether setup should open by itself on this connect. */
export function shouldOfferFirstRun(f: FirstRunFacts): boolean {
  return f.state === null && f.presetCount === 0 && !f.hasSession && !f.hasCountHistory;
}

export function hasCountHistory(store: Pick<KeyValueStore, 'getItem'>): boolean {
  try {
    return store.getItem(SESSION_KEY) !== null || store.getItem(LAST_PRESET_KEY) !== null;
  } catch {
    return false;
  }
}

// --- The draft the four steps fill in -------------------------------------

export type FirstRunSize = 'small' | 'medium' | 'large';
export const SIZES: readonly FirstRunSize[] = ['small', 'medium', 'large'];
export const SIZE_LABELS: Record<FirstRunSize, string> = { small: 'Small', medium: 'Medium', large: 'Large' };
/** Medium is each look's own size (T8 V6, for a 1920 × 1080 canvas). */
export const SIZE_FACTORS: Record<FirstRunSize, number> = { small: 0.75, medium: 1, large: 1.33 };

export type FirstRunMotion = AnimationConfig['type'];
/** In the order the board draws them; Pop is marked Suggested. */
export const MOTIONS: readonly FirstRunMotion[] = ['pop', 'fade', 'slideUp', 'flip', 'none'];
export const MOTION_LABELS: Record<FirstRunMotion, string> = {
  pop: 'Pop on each count',
  fade: 'Fade',
  slideUp: 'Slide up',
  flip: 'Flip',
  none: 'No motion',
};
export const SUGGESTED_MOTION: FirstRunMotion = 'pop';

export const LOOK_ORDER: readonly OverlayLook[] = ['lowerThird', 'centre', 'cornerBadge'];
/** The one-line caption under each look in step 2 (board "Wizard-Look"). */
export const LOOK_STEP_CAPTIONS: Record<OverlayLook, string> = {
  lowerThird: 'Under the action. Best for most services.',
  centre: 'Big, for the moment the count is the point.',
  cornerBadge: 'Small and out of the way for a long count.',
};
/** How Ready names the look: "Counter added to Main, as a lower third". */
export const LOOK_PHRASES: Record<OverlayLook, string> = {
  lowerThird: 'as a lower third',
  centre: 'in the centre',
  cornerBadge: 'as a corner badge',
};

export const DEFAULT_TEMPLATE = 'HALLELUJAH × {count}';
export const DEFAULT_PRESET_NAME = 'Sunday service';

export interface FirstRunDraft {
  template: string;
  startValue: string;
  finishValue: string;
  mode: Mode;
  intervalSeconds: number;
  look: OverlayLook;
  size: FirstRunSize;
  motion: FirstRunMotion;
  presetName: string;
}

export function defaultDraft(): FirstRunDraft {
  return {
    template: DEFAULT_TEMPLATE,
    startValue: '0',
    finishValue: '50',
    mode: 'manual',
    intervalSeconds: 1,
    look: 'lowerThird',
    size: 'medium',
    motion: SUGGESTED_MOTION,
    presetName: DEFAULT_PRESET_NAME,
  };
}

function parseWhole(raw: string): number | null {
  const t = raw.trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}

/** Step 1's one error line, or null when Start and Finish are fine. Same rule as Setup. */
export function rangeError(draft: Pick<FirstRunDraft, 'startValue' | 'finishValue'>): string | null {
  const s = parseWhole(draft.startValue);
  const f = parseWhole(draft.finishValue);
  if (s === null || f === null || !isValidCountValue(s) || !isValidCountValue(f)) {
    return `Enter whole numbers between 0 and ${MAX_VALUE} for Start and Finish`;
  }
  if (s === f) return 'Start and Finish must be different';
  return null;
}

export function startValueOf(draft: FirstRunDraft): number {
  return parseWhole(draft.startValue) ?? 0;
}

/** The style a look and size give: the look's own type, scaled. Same fields Setup saves for a new preset. */
export function draftStyle(look: OverlayLook, size: FirstRunSize): StyleConfig {
  const type = LOOK_TYPE[look];
  const k = SIZE_FACTORS[size];
  return {
    fontWeight: 700,
    alignH: 'center',
    alignV: 'middle',
    outline: null,
    shadow: null,
    background: null,
    paddingPx: 8,
    fontFamily: type.fontFamily,
    numberSizePx: Math.round(type.numberSizePx * k),
    textSizePx: Math.round(type.textSizePx * k),
    numberColor: type.numberColor,
    textColor: type.textColor,
    layout: type.layout,
    look,
  };
}

export function draftAnimation(motion: FirstRunMotion): AnimationConfig {
  return { type: motion, target: 'number', durationMs: 300 };
}

/** A count that stays on screen when it reaches the finish, as Setup starts new presets. */
export const DRAFT_COMPLETION: CompletionConfig = { kind: 'hold' };

export function draftTemplate(draft: FirstRunDraft): string | null {
  return draft.template.trim().length > 0 ? draft.template : null;
}

/** The preset "Save and go to Live" writes. Caller checks `rangeError` and the name first. */
export function buildFirstRunPreset(draft: FirstRunDraft, id: string, nowIso: string): Preset {
  return {
    schemaVersion: PRESET_SCHEMA_VERSION,
    id,
    title: draft.presetName.trim(),
    description: null,
    startValue: parseWhole(draft.startValue) ?? 0,
    finishValue: parseWhole(draft.finishValue) ?? 0,
    mode: draft.mode,
    intervalSeconds: draft.intervalSeconds,
    template: draftTemplate(draft),
    style: draftStyle(draft.look, draft.size),
    animation: draftAnimation(draft.motion),
    completion: DRAFT_COMPLETION,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

// --- Step 4: the scene list -----------------------------------------------

export interface SceneListEntry {
  sceneName: string;
  sceneIndex: number;
}

/**
 * Scene names in the order OBS's own Scenes list shows them. obs-websocket's
 * GetSceneList numbers scenes from the bottom of that list (index 0 is the
 * last one shown), so the highest index comes first.
 */
export function scenesInObsOrder(scenes: readonly SceneListEntry[]): string[] {
  return [...scenes].sort((a, b) => b.sceneIndex - a.sceneIndex).map((s) => s.sceneName);
}

export function parseSceneList(resp: Record<string, unknown>): SceneListEntry[] {
  const raw = Array.isArray(resp.scenes) ? (resp.scenes as unknown[]) : [];
  const out: SceneListEntry[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const name = (item as Record<string, unknown>).sceneName;
    const index = (item as Record<string, unknown>).sceneIndex;
    if (typeof name !== 'string') continue;
    out.push({ sceneName: name, sceneIndex: typeof index === 'number' ? index : 0 });
  }
  return out;
}
