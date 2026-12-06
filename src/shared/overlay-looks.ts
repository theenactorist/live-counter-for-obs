// T8 part 7 (board "Overlay looks"): three looks, each with a backdrop or a
// strong shadow so the count reads on bright stage video as well as dark.
// Shared by the overlay renderer and Setup's preview, like
// overlay-presentation.ts, so the two can never draw a look differently.
//
// A look sets two things:
//  - its frame: where it sits on the canvas, its backdrop, corners, shadow
//    and letter spacing (drawn by applyLookFrame, below), and
//  - its starting type (layout, typeface, colours, sizes), applied in Setup
//    when the look is picked; the operator can still change those after.
import type { OverlayLook, StyleConfig } from '../engine/types.js';

export const LOOK_LABELS: Record<OverlayLook, string> = {
  lowerThird: 'Lower third',
  centre: 'Centre',
  cornerBadge: 'Corner badge',
};

export const LOOK_CAPTIONS: Record<OverlayLook, string> = {
  lowerThird: 'Sits under the action',
  centre: 'For the big moment',
  cornerBadge: 'Out of the way',
};

/** What "Plain" (a style with no look, as every preset before 0.5) is called in Setup. */
export const PLAIN_LOOK_LABEL = 'No backdrop';

/** New presets start in this look. */
export const DEFAULT_LOOK: OverlayLook = 'lowerThird';

export type LookType = Pick<StyleConfig, 'layout' | 'fontFamily' | 'numberColor' | 'textColor' | 'numberSizePx' | 'textSizePx'>;

// Proportions from the board (a 390 px wide stage), sized for a 1920×1080
// canvas.
export const LOOK_TYPE: Record<OverlayLook, LookType> = {
  lowerThird: { layout: 'textBefore', fontFamily: 'Oswald', numberColor: '#e9b949', textColor: '#ffffff', numberSizePx: 150, textSizePx: 48 },
  centre: { layout: 'textAbove', fontFamily: 'Oswald', numberColor: '#ffffff', textColor: '#ffffff', numberSizePx: 360, textSizePx: 64 },
  cornerBadge: { layout: 'textAbove', fontFamily: 'Oswald', numberColor: '#1d1e21', textColor: '#3a2c08', numberSizePx: 130, textSizePx: 36 },
};

/** "No backdrop": the type every style had before 0.5 (DEFAULT_STYLE's colours and sizes, Inter). */
export const PLAIN_TYPE: LookType = {
  layout: 'textBefore',
  fontFamily: 'Inter',
  numberColor: '#ffffff',
  textColor: '#cccccc',
  numberSizePx: 96,
  textSizePx: 24,
};

interface LookFrame {
  /** Where on the canvas: flex alignment of the full-canvas container. */
  h: 'flex-start' | 'center' | 'flex-end';
  v: 'flex-start' | 'center' | 'flex-end';
  /** Distance from the canvas edge, in canvas px. */
  marginPx: number;
  /** Padding as fractions of the number's size: [top, sides, bottom]. */
  pad: [number, number, number];
  /** Corner radius as a fraction of the number's size. */
  radius: number;
  background: string;
  boxShadow: string;
  /** Extra text shadow on the number (Centre), or '' to keep the style's own. */
  numberShadow: string;
  /** Letter spacing on the words. */
  letterSpacing: string;
}

const FRAMES: Record<OverlayLook, LookFrame> = {
  lowerThird: {
    h: 'flex-start',
    v: 'flex-end',
    marginPx: 80,
    pad: [0.17, 0.35, 0.17],
    radius: 0.22,
    background: 'rgba(18, 17, 20, 0.86)',
    boxShadow: '',
    numberShadow: '',
    letterSpacing: '0.06em',
  },
  centre: {
    h: 'center',
    v: 'center',
    marginPx: 0,
    pad: [0.14, 0.35, 0.19],
    radius: 0.16,
    background: 'rgba(0, 0, 0, 0.58)',
    boxShadow: '',
    numberShadow: '0 2px 12px rgba(0, 0, 0, 0.5)',
    letterSpacing: '0.08em',
  },
  cornerBadge: {
    h: 'flex-end',
    v: 'flex-start',
    marginPx: 70,
    pad: [0.22, 0.39, 0.28],
    radius: 0.33,
    background: '#e9b949',
    boxShadow: '0 4px 14px rgba(0, 0, 0, 0.3)',
    numberShadow: '',
    letterSpacing: '0.1em',
  },
};

export function lookPlacement(look: OverlayLook): { h: LookFrame['h']; v: LookFrame['v']; marginPx: number } {
  const f = FRAMES[look];
  return { h: f.h, v: f.v, marginPx: f.marginPx };
}

/**
 * Draws a look's frame on the counter's own box (backdrop, corners, shadow,
 * padding) and words (letter spacing), or clears what an earlier look set
 * when `look` is undefined, leaving the style's own padding and background.
 */
export function applyLookFrame(
  nodes: { contentRoot: HTMLElement; numberEl: HTMLElement; beforeEl: HTMLElement; afterEl: HTMLElement },
  style: StyleConfig,
): void {
  const { contentRoot, numberEl, beforeEl, afterEl } = nodes;
  const look = style.look;
  if (look === undefined) {
    contentRoot.style.borderRadius = '';
    contentRoot.style.boxShadow = '';
    numberEl.style.lineHeight = '';
    beforeEl.style.letterSpacing = '';
    afterEl.style.letterSpacing = '';
    contentRoot.dataset.look = '';
    return;
  }
  const f = FRAMES[look];
  const n = style.numberSizePx;
  const px = (k: number): string => `${Math.round(n * k)}px`;
  contentRoot.dataset.look = look;
  contentRoot.style.padding = `${px(f.pad[0])} ${px(f.pad[1])} ${px(f.pad[2])}`;
  contentRoot.style.backgroundColor = f.background;
  contentRoot.style.borderRadius = px(f.radius);
  contentRoot.style.boxShadow = f.boxShadow;
  if (f.numberShadow !== '') numberEl.style.textShadow = f.numberShadow;
  // A tight line, as drawn, so the backdrop hugs the number.
  numberEl.style.lineHeight = '1';
  beforeEl.style.letterSpacing = f.letterSpacing;
  afterEl.style.letterSpacing = f.letterSpacing;
}
