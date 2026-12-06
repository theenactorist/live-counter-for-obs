// T8 part 4 (T6 Q2): the live-safety confirm. While viewers can see the
// counter, Start (from Live, Presets or Setup), Start again, End count, Show
// and Reset everything ask first, in a short sheet that says what viewers
// will see. Off air they act at once.
//
// "Viewers can see the counter" means OBS says the overlay source is active
// in Program (the merged relay/websocket `active` fact is true): only then
// can the confirm say what viewers will see. Show keeps the wider, locked
// `liveSafetyArmed` rule from PRD §8.11 (also when nothing can say and
// Studio Mode is off), with words that say OBS cannot tell.
//
// One sheet for the whole panel, drawn over every tab, so the three views
// that start a count ask the same way. It asks every time (no "don't ask
// again this session": these actions are rare, and each one changes what
// viewers see). Hotkeys from the Lua bridge still go straight through.
import { el, button } from './views/dom.js';
import { liveSafetyArmed, type LiveStatusSnapshot } from './live-status.js';

export interface OnAirRequest {
  /** Short question, e.g. "Start Sunday service on air?". */
  title: string;
  /** What viewers will see, e.g. "Viewers will see the counter appear at 0." */
  sees: string;
  /** The go button's words, e.g. "Start". */
  go: string;
  /** Red go button (End count, Reset everything). */
  danger?: boolean;
  /** Show only: also ask when OBS cannot tell and Studio Mode is off. */
  wide?: boolean;
}

export interface OnAirConfirm {
  /** True when OBS says the overlay is in Program: viewers can see it. */
  onAir(): boolean;
  /** The wider Show rule: on air, or unknown with Studio Mode off. */
  armed(): boolean;
  /** Same as onAir(); kept for the words ("ON AIR" or "MAY BE ON AIR"). */
  certain(): boolean;
  /** The one line Setup, Presets and Status add to their own confirms. */
  line(sees: string): string;
  /** Off air: runs `action` at once. On air: asks, and runs it on Go. */
  guard(req: OnAirRequest, action: () => void): void;
  /** Closes an open sheet without running its action. */
  close(): void;
  isOpen(): boolean;
}

export const STUDIO_OFF_PREFIX = 'OBS can’t tell if the overlay is on air (Studio Mode is off). If it is, ';

function mergedActive(s: LiveStatusSnapshot): boolean | null {
  if (s.relay.active === true || s.ws.active === true) return true;
  if (s.relay.active === false || s.ws.active === false) return false;
  return null;
}

export function createOnAirConfirm(opts: {
  snapshot: () => LiveStatusSnapshot | undefined;
  host: HTMLElement;
}): OnAirConfirm {
  let layer: HTMLElement | null = null;
  let returnFocus: HTMLElement | null = null;

  const armed = (): boolean => {
    const s = opts.snapshot();
    return s !== undefined && liveSafetyArmed(s);
  };
  const certain = (): boolean => {
    const s = opts.snapshot();
    return s !== undefined && mergedActive(s) === true;
  };
  const onAir = certain;
  const line = (sees: string): string => {
    if (certain()) return `On air: ${sees.charAt(0).toLowerCase()}${sees.slice(1)}`;
    return `${STUDIO_OFF_PREFIX}${sees.charAt(0).toLowerCase()}${sees.slice(1)}`;
  };

  function close(): void {
    if (layer === null) return;
    layer.remove();
    layer = null;
    document.removeEventListener('keydown', onKey, true);
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    returnFocus = null;
  }

  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && layer !== null) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }

  function guard(req: OnAirRequest, action: () => void): void {
    if (!(req.wide ? armed() : onAir())) {
      action();
      return;
    }
    close();
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // No backdrop: +1 and −1 stay usable while it is open (PRD §8.11), so a
    // count in progress never stalls behind a question.
    const l = el('div', { class: 'sheet-layer sheet-layer-live', 'data-testid': 'live-safety-layer' });
    const box = el('div', {
      class: 'sheet',
      role: 'alertdialog',
      'aria-modal': 'true',
      'aria-labelledby': 'live-safety-title',
      'aria-describedby': 'live-safety-text',
      'data-testid': 'live-safety-confirm',
      'data-certain': certain() ? 'true' : 'false',
    });
    const head = el('div', { class: 'sheet-onair-head' });
    head.appendChild(el('span', { class: 'sheet-onair-tag' }, certain() ? 'ON AIR' : 'MAY BE ON AIR'));
    box.appendChild(head);
    box.appendChild(el('h2', { class: 'sheet-title', id: 'live-safety-title' }, req.title));
    const text = certain() ? req.sees : `${STUDIO_OFF_PREFIX}${req.sees.charAt(0).toLowerCase()}${req.sees.slice(1)}`;
    box.appendChild(el('p', { class: 'sheet-text', id: 'live-safety-text', 'data-testid': 'live-safety-text' }, text));
    const actions = el('div', { class: 'sheet-actions' });
    const cancel = button('safety-cancel', 'Cancel', { extraClass: 'sheet-cancel' });
    cancel.addEventListener('click', close);
    const go = button('safety-proceed', req.go, { extraClass: req.danger ? 'sheet-go sheet-danger' : 'sheet-go' });
    go.addEventListener('click', () => {
      close();
      action();
    });
    actions.append(cancel, go);
    box.appendChild(actions);
    l.append(box);
    opts.host.appendChild(l);
    layer = l;
    document.addEventListener('keydown', onKey, true);
    cancel.focus({ preventScroll: true });
  }

  return { onAir, armed, certain, line, guard, close, isOpen: () => layer !== null };
}
