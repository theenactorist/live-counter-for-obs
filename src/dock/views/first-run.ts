// T10: the first-time setup screens (boards "Wizard-Text", "Wizard-Look",
// "Wizard-Motion", "Wizard-Scene" and "Wizard-Done" on the canvas page
// "OBS panel"). Mounted once by main.ts, outside boot(), so a reconnect
// (Try now, a settings save) never throws away what the operator chose. The
// tabs are hidden while it runs, so each screen has one thing to do.
//
// Nothing here goes on air: the preview is drawn in the panel, and step 4
// only puts the overlay into a scene. With no count running the overlay draws
// nothing, so even the Program scene shows nothing until a count starts from
// Live (which asks first if viewers can see it).
import type { ObsWsClient } from '../../protocol/obsws-client.js';
import type { DockStorage } from '../../protocol/persistence.js';
import { el, button, captureFocus, restoreFocus } from './dom.js';
import { createPresentationNodes, applyPresentation, animationTargets } from '../../shared/overlay-presentation.js';
import { lookPlacement, LOOK_LABELS } from '../../shared/overlay-looks.js';
import { keyframesFor, ANIMATION_EASING } from '../../shared/animation-keyframes.js';
import { formatValue } from '../../engine/format.js';
import { SPEED_LEVELS, type OverlayLook } from '../../engine/types.js';
import { runAddOverlayToScene, isAddOverlayBusy } from '../diagnostics.js';
import {
  type FirstRunDraft,
  defaultDraft,
  rangeError,
  startValueOf,
  draftStyle,
  draftTemplate,
  draftAnimation,
  buildFirstRunPreset,
  scenesInObsOrder,
  parseSceneList,
  LOOK_ORDER,
  LOOK_STEP_CAPTIONS,
  LOOK_PHRASES,
  MOTIONS,
  MOTION_LABELS,
  SUGGESTED_MOTION,
  SIZES,
  SIZE_LABELS,
} from '../first-run.js';
import type { Preset } from '../../engine/types.js';

export const FIRST_RUN_TITLE = 'FIRST-TIME SETUP';
export const SKIP_LABEL = 'Skip for now';
export const PREVIEW_TAG = 'Preview, not on air';
export const SCENE_INTRO =
  "Pick the scene viewers watch during the service. The counter goes into that scene's Sources as Live Counter Overlay, set up for you.";
export const SCENE_INFO = 'Nothing shows on screen until you start a count. Need it in more scenes? Add it from Status later.';
export const STUDIO_MODE_LINE = 'Studio Mode is on, so the counter reaches Program at your next Transition.';
export const IN_PROGRAM_TAG = 'In Program now';
export const NOT_CONNECTED_TITLE = 'Not connected to OBS';
export const NOT_CONNECTED_LINE = "The scene list comes from OBS. Check that OBS is open, then try again, or add the counter later from Live.";
export const TRY_NOW_LABEL = 'Try now';
export const LATER_LABEL = 'Do this later';
export const NOT_IN_SCENE_LINE = "The counter isn't in a scene yet. Add it from Live before you start.";
export const NAME_MISSING_TEXT = 'Give the preset a name.';

type Step = 1 | 2 | 3 | 4 | 'ready';

export interface FirstRunDeps {
  /** The current boot's client (main.ts replaces it on every reconnect). */
  client(): ObsWsClient;
  storage(): DockStorage;
  port(): number;
  plusKeyHint(): string | null;
  /** The OBS canvas size, or null when not known yet. */
  canvasSize(): { width: number; height: number } | null;
  /** Skip for now. */
  onSkip(): void;
  /** Ready's two buttons. `saved` is the preset written, or null for "without saving". */
  onDone(saved: Preset | null): void;
}

export interface FirstRunHandle {
  open(): void;
  close(): void;
  isOpen(): boolean;
  /** main.ts calls this after each boot(): listen to the new client. */
  clientChanged(): void;
}

const FALLBACK_CANVAS = { width: 1920, height: 1080 };

interface Ui {
  step: Step;
  draft: FirstRunDraft;
  rangeShown: boolean;
  /** Step 4. */
  scenes: string[] | null;
  programScene: string | null;
  studioMode: boolean;
  picked: string | null;
  scenesError: string | null;
  scenesLoading: boolean;
  adding: boolean;
  addError: string | null;
  /** Set when the counter was put into a scene (Ready says where). */
  added: { sceneName: string; look: OverlayLook } | null;
  nameError: boolean;
  saving: boolean;
}

function freshUi(): Ui {
  return {
    step: 1,
    draft: defaultDraft(),
    rangeShown: false,
    scenes: null,
    programScene: null,
    studioMode: false,
    picked: null,
    scenesError: null,
    scenesLoading: false,
    adding: false,
    addError: null,
    added: null,
    nameError: false,
    saving: false,
  };
}

export function mountFirstRun(container: HTMLElement, deps: FirstRunDeps): FirstRunHandle {
  let ui = freshUi();
  let open = false;
  let clientTeardown: (() => void) | null = null;

  // The preview: a 16:9 stage with the overlay drawn on a full-size canvas
  // inside it, scaled down, so the look sits where it will on air.
  const nodes = createPresentationNodes();
  let stageEl: HTMLElement | null = null;
  let canvasEl: HTMLElement | null = null;
  const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => fitPreview()) : null;

  function canvas(): { width: number; height: number } {
    const c = deps.canvasSize();
    return c !== null && c.width > 0 && c.height > 0 ? c : FALLBACK_CANVAS;
  }

  function previewValue(): number {
    // Step 3 shows the first count, so the motion has something to show.
    const start = startValueOf(ui.draft);
    return ui.step === 3 ? start + 1 : start;
  }

  function paintPreview(): void {
    applyPresentation(nodes, {
      style: draftStyle(ui.draft.look, ui.draft.size),
      template: draftTemplate(ui.draft),
      value: formatValue(previewValue()),
    });
    fitPreview();
  }

  function fitPreview(): void {
    if (stageEl === null || canvasEl === null) return;
    const c = canvas();
    const place = lookPlacement(ui.draft.look);
    canvasEl.style.width = `${c.width}px`;
    canvasEl.style.height = `${c.height}px`;
    canvasEl.style.justifyContent = place.h;
    canvasEl.style.alignItems = place.v;
    canvasEl.style.padding = `${place.marginPx}px`;
    const w = stageEl.clientWidth;
    const factor = w > 0 ? w / c.width : 0;
    canvasEl.style.transform = `scale(${factor})`;
    stageEl.style.height = `${Math.round(w * (c.height / c.width))}px`;
  }

  function playMotion(): void {
    const kf = keyframesFor(ui.draft.motion);
    if (kf === null) return;
    const style = draftStyle(ui.draft.look, ui.draft.size);
    for (const target of animationTargets(nodes, style.layout, draftAnimation(ui.draft.motion).target)) {
      if (typeof target.animate === 'function') target.animate(kf, { duration: 300, easing: ANIMATION_EASING });
    }
  }

  function buildPreview(opts: { replay: boolean }): HTMLElement {
    const wrap = el('div', { class: 'fr-preview-wrap' });
    const stage = el('div', { 'data-testid': 'fr-preview', class: 'fr-stage' });
    stage.appendChild(el('div', { class: 'fr-stage-floor', 'aria-hidden': 'true' }));
    stage.appendChild(el('div', { class: 'fr-stage-screen', 'aria-hidden': 'true' }));
    const cv = el('div', { class: 'fr-canvas' });
    cv.appendChild(nodes.contentRoot);
    nodes.contentRoot.setAttribute('data-testid', 'fr-preview-counter');
    nodes.numberEl.setAttribute('data-testid', 'fr-preview-number');
    stage.appendChild(cv);
    if (opts.replay) {
      const again = el('button', { type: 'button', 'data-testid': 'fr-play-again', class: 'fr-stage-btn' }, 'Play it again');
      again.addEventListener('click', () => playMotion());
      stage.appendChild(again);
    } else {
      stage.appendChild(el('span', { class: 'fr-stage-tag' }, PREVIEW_TAG));
    }
    wrap.appendChild(stage);
    stageEl = stage;
    canvasEl = cv;
    resizeObserver?.disconnect();
    resizeObserver?.observe(stage);
    return wrap;
  }

  // --- shell ---------------------------------------------------------------

  function header(): HTMLElement {
    const h = el('header', { class: 'fr-head' });
    const top = el('div', { class: 'fr-head-top' });
    top.appendChild(el('span', { class: 'fr-kicker' }, FIRST_RUN_TITLE));
    if (ui.step !== 'ready') {
      const skip = el('button', { type: 'button', 'data-testid': 'fr-skip', class: 'fr-skip' }, SKIP_LABEL);
      skip.addEventListener('click', () => deps.onSkip());
      top.appendChild(skip);
    }
    h.appendChild(top);
    if (ui.step !== 'ready') {
      const n = ui.step;
      const bar = el('div', { class: 'fr-progress', 'aria-hidden': 'true' });
      for (let i = 1; i <= 4; i++) bar.appendChild(el('span', { class: i <= n ? 'fr-seg fr-seg-on' : 'fr-seg' }));
      h.appendChild(bar);
      h.appendChild(el('span', { 'data-testid': 'fr-step', class: 'fr-step' }, `Step ${n} of 4`));
    }
    return h;
  }

  function footer(back: boolean, next: HTMLButtonElement): HTMLElement {
    const f = el('div', { class: back ? 'fr-foot fr-foot-two' : 'fr-foot' });
    if (back) {
      const b = button('fr-back', 'Back', { extraClass: 'fr-btn-ghost' });
      b.addEventListener('click', () => go(prevStep()));
      f.appendChild(b);
    }
    f.appendChild(next);
    return f;
  }

  function prevStep(): Step {
    if (ui.step === 2) return 1;
    if (ui.step === 3) return 2;
    if (ui.step === 4) return 3;
    return 1;
  }

  function go(step: Step): void {
    ui.step = step;
    if (step === 4) loadScenes();
    render();
    // Put focus on the new screen's heading, so a keyboard or screen reader
    // starts at the top of it.
    container.querySelector<HTMLElement>('.fr-title')?.focus();
    if (step === 3) playMotion();
  }

  function segmented(testid: string, label: string, options: Array<{ key: string; text: string; on: boolean; pick: () => void }>): HTMLElement {
    const g = el('div', { 'data-testid': testid, class: 'fr-seg-group', role: 'group', 'aria-label': label });
    for (const o of options) {
      const b = el('button', { type: 'button', 'data-testid': `${testid}-${o.key}`, class: o.on ? 'fr-seg-btn fr-on' : 'fr-seg-btn', 'aria-pressed': String(o.on) }, o.text);
      b.addEventListener('click', o.pick);
      g.appendChild(b);
    }
    return g;
  }

  function field(id: string, label: string, input: HTMLElement): HTMLElement {
    const w = el('div', { class: 'fr-field' });
    w.appendChild(el('label', { class: 'fr-label', for: id }, label));
    w.appendChild(input);
    return w;
  }

  function textInput(testid: string, id: string, value: string, onInput: (v: string) => void, extra: Record<string, string> = {}): HTMLInputElement {
    const i = el('input', { 'data-testid': testid, id, class: 'fr-input', type: 'text', ...extra }) as HTMLInputElement;
    i.value = value;
    i.addEventListener('input', () => onInput(i.value));
    return i;
  }

  // --- step 1: what should it say -------------------------------------------

  function renderText(body: HTMLElement): HTMLElement {
    body.appendChild(buildPreview({ replay: false }));
    const main = el('div', { class: 'fr-body' });
    main.appendChild(el('h2', { class: 'fr-title', tabindex: '-1' }, 'What should it say?'));

    const words = el('div', { class: 'fr-field' });
    words.appendChild(el('label', { class: 'fr-label', for: 'fr-template' }, 'On screen'));
    words.appendChild(textInput('fr-template', 'fr-template', ui.draft.template, (v) => {
      ui.draft.template = v;
      paintPreview();
    }));
    words.appendChild(el('p', { class: 'fr-hint' }, '{count} is where the number goes.'));
    main.appendChild(words);

    const pair = el('div', { class: 'fr-pair' });
    const errorLine = el('p', { 'data-testid': 'fr-range-error', class: 'fr-error' });
    const paintRange = (): void => {
      const msg = rangeError(ui.draft);
      errorLine.textContent = ui.rangeShown && msg !== null ? msg : '';
      errorLine.hidden = !(ui.rangeShown && msg !== null);
    };
    pair.appendChild(field('fr-start', 'Start at', textInput('fr-start', 'fr-start', ui.draft.startValue, (v) => {
      ui.draft.startValue = v;
      paintPreview();
      paintRange();
    }, { inputmode: 'numeric' })));
    pair.appendChild(field('fr-finish', 'Finish at', textInput('fr-finish', 'fr-finish', ui.draft.finishValue, (v) => {
      ui.draft.finishValue = v;
      paintRange();
    }, { inputmode: 'numeric' })));
    main.appendChild(pair);
    paintRange();
    main.appendChild(errorLine);

    main.appendChild(segmented('fr-mode', 'How it counts', [
      { key: 'manual', text: 'Manual', on: ui.draft.mode === 'manual', pick: () => { ui.draft.mode = 'manual'; render(); } },
      { key: 'automatic', text: 'Automatic', on: ui.draft.mode === 'automatic', pick: () => { ui.draft.mode = 'automatic'; render(); } },
    ]));
    if (ui.draft.mode === 'automatic') {
      const sel = el('select', { 'data-testid': 'fr-interval', id: 'fr-interval', class: 'fr-input' }) as HTMLSelectElement;
      for (const s of SPEED_LEVELS) {
        const o = el('option', { value: String(s) }, s === 1 ? 'Every second' : `Every ${s} seconds`);
        if (s === ui.draft.intervalSeconds) o.selected = true;
        sel.appendChild(o);
      }
      sel.addEventListener('change', () => {
        ui.draft.intervalSeconds = Number(sel.value);
      });
      main.appendChild(field('fr-interval', 'How often', sel));
    }
    body.appendChild(main);

    const next = button('fr-next', 'Next', { extraClass: 'fr-btn-gold' });
    next.addEventListener('click', () => {
      if (rangeError(ui.draft) !== null) {
        ui.rangeShown = true;
        paintRange();
        container.querySelector<HTMLElement>('[data-testid="fr-start"]')?.focus();
        return;
      }
      go(2);
    });
    return footer(false, next);
  }

  // --- step 2: where should it show ------------------------------------------

  function lookThumb(look: OverlayLook): HTMLElement {
    // A small drawing of the look on a stage, as on the board, with the
    // operator's own words and start number.
    const t = el('span', { class: `fr-thumb fr-thumb-${look}`, 'aria-hidden': 'true' });
    t.appendChild(el('span', { class: 'fr-thumb-floor' }));
    const chip = el('span', { class: 'fr-thumb-chip' });
    const words = (draftTemplate(ui.draft) ?? '').replace('{count}', '').trim();
    if (words !== '') chip.appendChild(el('span', { class: 'fr-thumb-words' }, words));
    chip.appendChild(el('span', { class: 'fr-thumb-num' }, formatValue(startValueOf(ui.draft))));
    t.appendChild(chip);
    return t;
  }

  function renderLook(body: HTMLElement): HTMLElement {
    const main = el('div', { class: 'fr-body' });
    const intro = el('div', { class: 'fr-intro' });
    intro.appendChild(el('h2', { class: 'fr-title', tabindex: '-1' }, 'Where should it show?'));
    intro.appendChild(el('p', { class: 'fr-sub' }, 'Pick a look. You can change colours and size later in Setup.'));
    main.appendChild(intro);

    const group = el('div', { 'data-testid': 'fr-looks', class: 'fr-looks', role: 'radiogroup', 'aria-label': 'Look' });
    for (const look of LOOK_ORDER) {
      const on = ui.draft.look === look;
      const b = el('button', {
        type: 'button',
        role: 'radio',
        'aria-checked': String(on),
        'data-testid': `fr-look-${look}`,
        class: on ? 'fr-look fr-on' : 'fr-look',
      });
      b.appendChild(lookThumb(look));
      const words = el('span', { class: 'fr-look-words' });
      words.appendChild(el('span', { class: 'fr-look-name' }, LOOK_LABELS[look]));
      words.appendChild(el('span', { class: 'fr-look-cap' }, LOOK_STEP_CAPTIONS[look]));
      b.appendChild(words);
      b.appendChild(el('span', { class: on ? 'fr-tick fr-tick-on' : 'fr-tick', 'aria-hidden': 'true' }));
      b.addEventListener('click', () => {
        ui.draft.look = look;
        render();
      });
      group.appendChild(b);
    }
    main.appendChild(group);

    const size = el('div', { class: 'fr-field fr-size' });
    size.appendChild(el('span', { class: 'fr-label' }, 'Size'));
    size.appendChild(segmented('fr-size', 'Size', SIZES.map((s) => ({
      key: s,
      text: SIZE_LABELS[s],
      on: ui.draft.size === s,
      pick: () => { ui.draft.size = s; render(); },
    }))));
    main.appendChild(size);
    body.appendChild(main);

    const next = button('fr-next', 'Next', { extraClass: 'fr-btn-gold' });
    next.addEventListener('click', () => go(3));
    return footer(true, next);
  }

  // --- step 3: how should it move --------------------------------------------

  function renderMotion(body: HTMLElement): HTMLElement {
    body.appendChild(buildPreview({ replay: true }));
    const main = el('div', { class: 'fr-body' });
    main.appendChild(el('h2', { class: 'fr-title', tabindex: '-1' }, 'How should it move?'));
    const group = el('div', { 'data-testid': 'fr-motions', class: 'fr-options', role: 'radiogroup', 'aria-label': 'Motion' });
    for (const m of MOTIONS) {
      const on = ui.draft.motion === m;
      const b = el('button', {
        type: 'button',
        role: 'radio',
        'aria-checked': String(on),
        'data-testid': `fr-motion-${m}`,
        class: on ? 'fr-opt fr-on' : 'fr-opt',
      });
      b.appendChild(el('span', { class: on ? 'fr-dot fr-dot-on' : 'fr-dot', 'aria-hidden': 'true' }));
      const words = el('span', { class: 'fr-opt-words' });
      words.appendChild(el('span', { class: 'fr-opt-name' }, MOTION_LABELS[m]));
      if (m === SUGGESTED_MOTION) words.appendChild(el('span', { class: 'fr-suggested' }, 'Suggested'));
      b.appendChild(words);
      b.addEventListener('click', () => {
        ui.draft.motion = m;
        render();
        playMotion();
      });
      group.appendChild(b);
    }
    main.appendChild(group);
    body.appendChild(main);
    const next = button('fr-next', 'Next', { extraClass: 'fr-btn-gold' });
    next.addEventListener('click', () => go(4));
    return footer(true, next);
  }

  // --- step 4: add it to a scene ---------------------------------------------

  let scenesToken = 0;
  function loadScenes(): void {
    const client = deps.client();
    if (client.state !== 'identified') {
      ui.scenes = null;
      ui.scenesLoading = false;
      return;
    }
    const token = ++scenesToken;
    ui.scenesLoading = true;
    ui.scenesError = null;
    void Promise.all([client.request('GetSceneList'), client.request('GetStudioModeEnabled').catch(() => ({}))]).then(
      ([list, studio]) => {
        if (token !== scenesToken) return;
        ui.scenesLoading = false;
        const names = scenesInObsOrder(parseSceneList(list));
        const program = typeof list.currentProgramSceneName === 'string' ? list.currentProgramSceneName : null;
        ui.scenes = names;
        ui.programScene = program;
        ui.studioMode = (studio as Record<string, unknown>).studioModeEnabled === true;
        if (ui.picked === null || !names.includes(ui.picked)) {
          ui.picked = program !== null && names.includes(program) ? program : (names[0] ?? null);
        }
        if (open && ui.step === 4) render();
      },
      (err: unknown) => {
        if (token !== scenesToken) return;
        ui.scenesLoading = false;
        ui.scenesError = err instanceof Error ? err.message : String(err);
        if (open && ui.step === 4) render();
      },
    );
  }

  function renderScene(body: HTMLElement): HTMLElement {
    const main = el('div', { class: 'fr-body' });
    const intro = el('div', { class: 'fr-intro' });
    intro.appendChild(el('h2', { class: 'fr-title', tabindex: '-1' }, 'Add it to a scene'));
    intro.appendChild(el('p', { class: 'fr-sub' }, SCENE_INTRO));
    main.appendChild(intro);

    const connected = deps.client().state === 'identified';
    if (!connected) {
      const box = el('div', { 'data-testid': 'fr-not-connected', class: 'fr-box fr-box-warn' });
      box.appendChild(el('strong', { class: 'fr-box-title' }, NOT_CONNECTED_TITLE));
      box.appendChild(el('span', {}, NOT_CONNECTED_LINE));
      main.appendChild(box);
      body.appendChild(main);
      const f = el('div', { class: 'fr-foot fr-foot-stack' });
      const tryNow = button('fr-try-now', TRY_NOW_LABEL, { extraClass: 'fr-btn-gold' });
      tryNow.addEventListener('click', () => {
        deps.client().connect();
        tryNow.textContent = 'Connecting…';
        tryNow.disabled = true;
        // If OBS doesn't answer, give the button back.
        setTimeout(() => {
          if (open && ui.step === 4 && deps.client().state !== 'identified') render();
        }, 3000);
      });
      const later = button('fr-later', LATER_LABEL, { extraClass: 'fr-btn-text' });
      later.addEventListener('click', () => {
        ui.added = null;
        go('ready');
      });
      const back = button('fr-back', 'Back', { extraClass: 'fr-btn-text' });
      back.addEventListener('click', () => go(3));
      f.appendChild(tryNow);
      f.appendChild(later);
      f.appendChild(back);
      return f;
    }

    if (ui.scenes === null || ui.scenesLoading) {
      if (ui.scenesError !== null) {
        main.appendChild(el('p', { 'data-testid': 'fr-scenes-error', class: 'fr-error' }, `OBS didn't send the scene list: ${ui.scenesError}`));
        const again = button('fr-scenes-retry', 'Check again', { extraClass: 'fr-btn-ghost' });
        again.addEventListener('click', () => {
          loadScenes();
          render();
        });
        main.appendChild(again);
      } else {
        main.appendChild(el('p', { 'data-testid': 'fr-scenes-loading', class: 'fr-sub' }, 'Getting your scenes from OBS…'));
        if (ui.scenes === null && !ui.scenesLoading) loadScenes();
      }
    } else {
      const group = el('div', { 'data-testid': 'fr-scenes', class: 'fr-options', role: 'radiogroup', 'aria-label': 'Scene' });
      for (const name of ui.scenes) {
        const on = ui.picked === name;
        const b = el('button', {
          type: 'button',
          role: 'radio',
          'aria-checked': String(on),
          'data-testid': 'fr-scene',
          'data-scene': name,
          class: on ? 'fr-opt fr-on' : 'fr-opt',
        });
        b.appendChild(el('span', { class: on ? 'fr-dot fr-dot-on' : 'fr-dot', 'aria-hidden': 'true' }));
        const words = el('span', { class: 'fr-opt-words' });
        words.appendChild(el('span', { class: 'fr-opt-name' }, name));
        if (name === ui.programScene) words.appendChild(el('span', { 'data-testid': 'fr-in-program', class: 'fr-program-tag' }, IN_PROGRAM_TAG));
        b.appendChild(words);
        b.addEventListener('click', () => {
          ui.picked = name;
          ui.addError = null;
          render();
        });
        group.appendChild(b);
      }
      main.appendChild(group);
      if (ui.studioMode) main.appendChild(el('p', { 'data-testid': 'fr-studio-mode', class: 'fr-sub' }, STUDIO_MODE_LINE));
    }
    const info = el('div', { class: 'fr-box' });
    info.appendChild(el('span', { class: 'fr-info-icon', 'aria-hidden': 'true' }, 'i'));
    info.appendChild(el('span', {}, SCENE_INFO));
    main.appendChild(info);
    if (ui.addError !== null) main.appendChild(el('p', { 'data-testid': 'fr-add-error', class: 'fr-error', role: 'alert' }, ui.addError));
    body.appendChild(main);

    const picked = ui.picked;
    const label = ui.adding ? 'Adding…' : picked !== null ? `Add to ${picked}` : 'Add to a scene';
    const add = button('fr-add', label, { extraClass: 'fr-btn-gold', disabled: picked === null || ui.adding || isAddOverlayBusy() });
    add.addEventListener('click', () => {
      if (picked === null) return;
      ui.adding = true;
      ui.addError = null;
      render();
      void runAddOverlayToScene(deps.client(), picked, deps.port()).then((result) => {
        ui.adding = false;
        if (!open) return;
        if (result.ok) {
          ui.added = { sceneName: result.sceneName, look: ui.draft.look };
          go('ready');
        } else {
          ui.addError = `Couldn't add it: ${result.message}`;
          render();
        }
      });
    });
    return footer(true, add);
  }

  // --- ready -------------------------------------------------------------------

  function check(testid: string, ok: boolean, text: string): HTMLElement {
    const li = el('li', { 'data-testid': testid, class: ok ? 'fr-check' : 'fr-check fr-check-warn' });
    li.appendChild(el('span', { class: ok ? 'fr-led' : 'fr-led fr-led-warn', 'aria-hidden': 'true' }));
    li.appendChild(el('span', {}, text));
    return li;
  }

  function renderReady(body: HTMLElement): HTMLElement {
    const main = el('div', { class: 'fr-body fr-ready' });
    const top = el('div', { class: 'fr-intro' });
    top.appendChild(el('span', { class: 'fr-done-mark', 'aria-hidden': 'true' }));
    top.appendChild(el('h2', { class: 'fr-title fr-title-big', tabindex: '-1' }, "You're ready"));
    top.appendChild(el('p', { class: 'fr-sub' }, "Here's what is set up."));
    main.appendChild(top);

    const list = el('ul', { 'data-testid': 'fr-checks', class: 'fr-checks' });
    const connected = deps.client().state === 'identified';
    list.appendChild(check('fr-check-connected', connected, connected ? 'Connected to OBS' : 'Not connected to OBS yet'));
    list.appendChild(
      ui.added !== null
        ? check('fr-check-scene', true, `Counter added to ${ui.added.sceneName}, ${LOOK_PHRASES[ui.added.look]}`)
        : check('fr-check-scene', false, NOT_IN_SCENE_LINE),
    );
    const hint = deps.plusKeyHint();
    list.appendChild(
      hint !== null
        ? check('fr-check-keys', true, `Keys ready: +1 is ${hint}`)
        : check('fr-check-keys', false, 'No key is set for +1. Set one in OBS Settings → Hotkeys.'),
    );
    main.appendChild(list);

    const save = el('div', { class: 'fr-field' });
    save.appendChild(el('label', { class: 'fr-label', for: 'fr-name' }, 'Save it as a preset'));
    const name = textInput('fr-name', 'fr-name', ui.draft.presetName, (v) => {
      ui.draft.presetName = v;
      if (ui.nameError && v.trim() !== '') {
        ui.nameError = false;
        nameErr.hidden = true;
      }
    });
    save.appendChild(name);
    const nameErr = el('p', { 'data-testid': 'fr-name-error', class: 'fr-error' }, NAME_MISSING_TEXT);
    nameErr.hidden = !ui.nameError;
    save.appendChild(nameErr);
    save.appendChild(el('span', { class: 'fr-hint' }, 'Next time, start it with one tap from Presets.'));
    main.appendChild(save);
    body.appendChild(main);

    const f = el('div', { class: 'fr-foot fr-foot-stack' });
    const saveBtn = button('fr-save', ui.saving ? 'Saving…' : 'Save and go to Live', { extraClass: 'fr-btn-gold', disabled: ui.saving });
    saveBtn.addEventListener('click', () => void saveAndFinish());
    const without = button('fr-without', 'Go to Live without saving', { extraClass: 'fr-btn-text' });
    without.addEventListener('click', () => deps.onDone(null));
    f.appendChild(saveBtn);
    f.appendChild(without);
    return f;
  }

  async function saveAndFinish(): Promise<void> {
    if (ui.draft.presetName.trim() === '') {
      ui.nameError = true;
      render();
      container.querySelector<HTMLElement>('[data-testid="fr-name"]')?.focus();
      return;
    }
    ui.saving = true;
    render();
    const storage = deps.storage();
    const existing = (await storage.loadPresets()).value ?? [];
    const now = new Date().toISOString();
    const preset = buildFirstRunPreset(ui.draft, crypto.randomUUID(), now);
    storage.savePresets([...existing, preset]);
    ui.saving = false;
    deps.onDone(preset);
  }

  // --- render ------------------------------------------------------------------

  function render(): void {
    const focus = captureFocus(container);
    container.replaceChildren();
    stageEl = null;
    canvasEl = null;
    resizeObserver?.disconnect();
    if (!open) return;
    const root = el('div', { 'data-testid': 'first-run', class: `fr-root fr-step-${ui.step}` });
    root.appendChild(header());
    const body = el('div', { class: 'fr-scroll' });
    let foot: HTMLElement;
    if (ui.step === 1) foot = renderText(body);
    else if (ui.step === 2) foot = renderLook(body);
    else if (ui.step === 3) foot = renderMotion(body);
    else if (ui.step === 4) foot = renderScene(body);
    else foot = renderReady(body);
    root.appendChild(body);
    root.appendChild(foot);
    container.appendChild(root);
    if (stageEl !== null) paintPreview();
    restoreFocus(container, focus);
  }

  function listen(): void {
    clientTeardown?.();
    const client = deps.client();
    const offIdentified = client.on('identified', () => {
      if (!open) return;
      if (ui.step === 4) loadScenes();
      if (ui.step === 4 || ui.step === 'ready') render();
    });
    const offDisconnected = client.on('disconnected', () => {
      if (open && (ui.step === 4 || ui.step === 'ready')) render();
    });
    clientTeardown = () => {
      offIdentified();
      offDisconnected();
    };
  }

  return {
    open(): void {
      ui = freshUi();
      open = true;
      container.hidden = false;
      render();
      container.querySelector<HTMLElement>('.fr-title')?.focus();
    },
    close(): void {
      open = false;
      container.hidden = true;
      render();
    },
    isOpen: () => open,
    clientChanged(): void {
      listen();
      if (open) {
        if (ui.step === 4) loadScenes();
        render();
      }
    },
  };
}
