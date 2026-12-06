// T8: the Live tab's status bar (design canvas, page "OBS panel"). It sits
// under the tabs and says in one word whether viewers can see the counter.
// Driven by the existing live-status decision table (`chipFrom` in
// live-status.ts, unchanged): this module only maps that answer, plus
// "is there a count" and "is OBS connected", onto what the bar shows.
//
// Order matters: no count beats everything (there is nothing to see), then
// a lost OBS connection (the bar cannot know what viewers see), then the
// chip's own answer.
import type { ChipState } from './live-status.js';

export type BarKind = 'on-air' | 'preview' | 'hidden' | 'not-connected' | 'no-count' | 'shown' | 'not-seen';
export type BarAction = 'hide' | 'show' | 'try-now' | null;

export interface BarInputs {
  hasSession: boolean;
  /** True once the OBS connection has been lost for longer than the grace window. */
  offline: boolean;
  chip: ChipState;
  /** The session's own Show/Hide flag (what the overlay is told to draw). */
  overlayVisible: boolean;
}

export interface BarView {
  kind: BarKind;
  title: string;
  text: string;
  action: BarAction;
  actionLabel: string | null;
}

export const BAR_NO_COUNT: BarView = {
  kind: 'no-count',
  title: 'NO COUNT RUNNING',
  text: 'Nothing is on screen',
  action: null,
  actionLabel: null,
};

export const BAR_NOT_CONNECTED: BarView = {
  kind: 'not-connected',
  title: 'NOT CONNECTED',
  text: 'Trying OBS again every few seconds',
  action: 'try-now',
  actionLabel: 'Try now',
};

function showHide(overlayVisible: boolean): { action: BarAction; actionLabel: string } {
  return overlayVisible ? { action: 'hide', actionLabel: 'Hide' } : { action: 'show', actionLabel: 'Show' };
}

export function barFrom(i: BarInputs): BarView {
  if (!i.hasSession) return BAR_NO_COUNT;
  if (i.offline) return BAR_NOT_CONNECTED;
  switch (i.chip) {
    case 'live':
      return { kind: 'on-air', title: 'ON AIR', text: 'Viewers can see the counter', action: 'hide', actionLabel: 'Hide' };
    case 'showing-preview':
      return { kind: 'preview', title: 'PREVIEW ONLY', text: 'Shown in Preview, not on air yet', action: 'hide', actionLabel: 'Hide' };
    case 'hidden':
      // The button always follows the session's own Show/Hide flag. HIDDEN
      // with that flag on means OBS is not showing the source (not in
      // Program or Preview, or its eye is off), so the fix is in OBS.
      return i.overlayVisible
        ? { kind: 'hidden', title: 'HIDDEN', text: 'The overlay is not in Program or Preview', action: 'hide', actionLabel: 'Hide' }
        : { kind: 'hidden', title: 'HIDDEN', text: 'Viewers can’t see it', action: 'show', actionLabel: 'Show' };
    case 'showing':
      // The overlay page is drawing the count, but OBS has not said whether
      // its source is in Program (no board for this; T8 Q).
      return { kind: 'shown', title: 'SHOWN', text: 'On the overlay. OBS can’t say if it is on air.', ...showHide(i.overlayVisible) };
    case 'unknown':
    default:
      // No overlay page has spoken yet: most often it is not in any scene.
      return { kind: 'not-seen', title: 'OVERLAY NOT FOUND', text: 'Add it to a scene in the Status tab', ...showHide(i.overlayVisible) };
  }
}
