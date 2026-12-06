// Presets view (Task 2.6) — list, search, load-into-Setup, start, duplicate,
// delete. `storage.loadPresets()` is async, so the initial render shows a
// loading placeholder until it resolves; `refresh()` (exposed on the handle)
// lets main.ts re-pull the list whenever the Presets tab is (re)activated,
// so edits made in Setup (which writes through the same DockStorage) show up
// without this view needing a live subscription to Setup.
//
// `preset-start` on an active session implements PRD §8.7's Restart-vs-Keep
// prompt: `preset-replace-confirm` offers `preset-restart` (fresh session at
// the preset's start value), `preset-keep-value` (keep the current session's
// value, clamped into the new preset's range, with a visible warning when
// clamping actually changes it), or `preset-replace-cancel` (back out).
//
// Escaping discipline: preset titles/descriptions are operator content —
// every dynamic string here goes through `textContent`, never `innerHTML`.
//
// Task 2.9 adds export/import via the clipboard (no file-picker dependency —
// works in OBS's embedded CEF docks): `presets-export` copies a versioned
// envelope built from a fresh `loadPresets()`; `presets-import` reveals a
// textarea the operator pastes into, and `import-apply` re-validates the
// WHOLE pasted array through the same engine pipeline (serializePresets +
// loadPresets) that every other persisted preset goes through, all-or-
// nothing, before assigning fresh ids and merging against another fresh
// `loadPresets()` fetch.
import type { OnAirConfirm } from '../on-air-confirm.js';
import { startPresetSession } from '../start-preset.js';
import type { Preset } from '../../engine/types.js';
import { rangeOf } from '../../engine/types.js';
import type { SessionConfig } from '../../engine/counter.js';
import type { SessionController } from '../controller.js';
import type { DockStorage } from '../../protocol/persistence.js';
import { generateNonce } from '../../protocol/bus.js';
import { loadPresets as engineLoadPresets, serializePresets } from '../../engine/migrate.js';
import { el, button, captureFocus, restoreFocus } from './dom.js';
import type { Platform } from '../key-hint.js';

export interface PresetsViewHandle {
  destroy(): void;
  /** Re-pulls the preset list from storage (main.ts calls this when the Presets tab is activated). */
  refresh(): void;
}

export interface MountPresetsViewOptions {
  controller: SessionController;
  /** T8 part 4: the panel's one live-safety confirm. */
  onAir?: OnAirConfirm;
  storage: DockStorage;
  onLoadPreset: (preset: Preset) => void;
  onSessionStarted: () => void;
  /** T8 part 5: "+ New" opens Setup with a fresh form. */
  onNewPreset?: () => void;
  /**
   * R2: which system the panel runs on. OBS on a Mac saves the file straight
   * to Downloads (seen in real OBS, T8 part 9), so the Mac line says so;
   * nothing has shown where OBS on Windows puts it, so that line names only
   * the file.
   */
  platform?: Platform;
}

interface ReplaceConfirmState {
  preset: Preset;
  currentValue: number;
  lo: number;
  hi: number;
  willClamp: boolean;
}

interface PresetsUiState {
  presets: Preset[];
  loaded: boolean;
  search: string;
  deleteConfirmId: string | null;
  replaceConfirm: ReplaceConfirmState | null;
  exportFeedback: string | null;
  exportError: string | null;
  importError: string | null;
  importFeedback: string | null;
  /** T8 part 5: the row whose ⋯ menu is open. */
  menuOpenId: string | null;
}

// Task 2.9 — export/import via clipboard. The envelope shape is deliberately
// tiny (app/kind/v tag + timestamp + the presets array itself) so a future
// schema bump can add fields without breaking this structural check; the
// PRESETS themselves are re-validated through the full engine pipeline
// (loadPresets/serializePresets) below rather than trusted at face value.
interface PresetExportEnvelope {
  app: 'live-counter';
  kind: 'preset-export';
  v: 1;
  exportedAt: string;
  presets: unknown[];
}

function isPresetExportEnvelope(x: unknown): x is PresetExportEnvelope {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const { app, kind, v, exportedAt, presets } = x as Record<string, unknown>;
  return (
    app === 'live-counter' &&
    kind === 'preset-export' &&
    v === 1 &&
    typeof exportedAt === 'string' &&
    Array.isArray(presets)
  );
}

const EXPORT_CONFIRM_MS = 4000;
/** T8 part 5: the file "Save presets to a file" writes. */
export const PRESETS_FILE_NAME = 'live-counter-presets.json';

/** The line under Save presets to a file once the file is written. */
export function exportSavedLine(count: number, platform: Platform): string {
  const what = `${count} ${count === 1 ? 'preset' : 'presets'}`;
  return platform === 'mac'
    ? `${what} saved to your Downloads folder (${PRESETS_FILE_NAME}).`
    : `${what} saved as ${PRESETS_FILE_NAME}.`;
}
const IMPORT_CONFIRM_MS = 4000;

// Idempotent, batch-aware uniqueness: try the base title, then " (imported)",
// then " (imported 2)", " (imported 3)", ... until `seen` no longer has a
// match. Callers add each RESULT to `seen` before computing the next one, so
// this handles both "collides with something already on disk" and "collides
// with a title already assigned earlier in this same import batch" the same
// way — repeated re-imports of the same export (without wiping storage in
// between) never produce two presets sharing a title.
function uniqueTitle(base: string, seen: ReadonlySet<string>): string {
  if (!seen.has(base)) return base;
  let candidate = `${base} (imported)`;
  let n = 2;
  while (seen.has(candidate)) {
    candidate = `${base} (imported ${n})`;
    n += 1;
  }
  return candidate;
}

export function mountPresetsView(container: HTMLElement, opts: MountPresetsViewOptions): PresetsViewHandle {
  const ui: PresetsUiState = {
    presets: [],
    loaded: false,
    search: '',
    deleteConfirmId: null,
    replaceConfirm: null,
    exportFeedback: null,
    exportError: null,
    importError: null,
    importFeedback: null,
    menuOpenId: null,
  };

  let exportConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let importConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  // Phase 2 final-review fix (code-quality:P2-Q-03): every handler below
  // awaits storage before calling render(), and main.ts's boot() (a
  // settings-save reconnect) can tear this view down mid-await. Without a
  // flag, the continuation would resolve afterward and paint THIS mount's
  // DOM — wired to a disposed SessionController and a closed client's
  // DockStorage — over the freshly-mounted replacement. Checked after every
  // await, and at the top of render() so no path can forget.
  let destroyed = false;

  async function refresh(): Promise<void> {
    const outcome = await opts.storage.loadPresets();
    if (destroyed) return;
    ui.presets = outcome.value ?? [];
    ui.loaded = true;
    render();
  }

  function startFromPreset(preset: Preset): void {
    startPresetSession(opts.controller, preset);
    opts.onSessionStarted();
  }

  function startFromPresetKeepValue(preset: Preset, currentValue: number, lo: number, hi: number): void {
    const clamped = Math.min(Math.max(currentValue, lo), hi);
    startFromPreset(preset);
    // createSession always sets currentValue = startValue; only jump if the
    // kept (possibly clamped) value actually differs from that.
    if (clamped !== preset.startValue) {
      opts.controller.dispatch({ type: 'jump', value: clamped, nonce: generateNonce() });
    }
  }

  function onPresetStart(preset: Preset): void {
    const activeSession = opts.controller.getState().session;
    if (activeSession !== null) {
      const { lo, hi } = rangeOf({ startValue: preset.startValue, finishValue: preset.finishValue });
      const willClamp = activeSession.currentValue < lo || activeSession.currentValue > hi;
      ui.replaceConfirm = { preset, currentValue: activeSession.currentValue, lo, hi, willClamp };
      render();
      return;
    }
    // T8 part 4: on air, Start asks first; off air it starts at once.
    const go = (): void => startFromPreset(preset);
    if (opts.onAir) {
      opts.onAir.guard(
        { title: `Start ${preset.title} on air?`, sees: `Viewers will see the counter appear at ${preset.startValue}.`, go: 'Start' },
        go,
      );
    } else go();
  }

  // Review fix (Important 3): both mutations below re-fetch the current
  // presets straight from storage immediately before computing `next`,
  // mirroring performSave()'s pattern in setup.ts, rather than trusting this
  // view's own possibly-stale `ui.presets` cache. Without this, a concurrent
  // edit from another window/tab (or Setup saving a preset since this list
  // was last loaded) would be silently discarded — savePresets() overwrites
  // the whole array, so mutating a stale copy loses whatever changed since.
  async function onDuplicate(preset: Preset): Promise<void> {
    const outcome = await opts.storage.loadPresets();
    if (destroyed) return;
    const existing = outcome.value ?? [];
    const now = new Date().toISOString();
    const copy: Preset = { ...preset, id: crypto.randomUUID(), title: `${preset.title} (copy)`, createdAt: now, updatedAt: now };
    const next = [...existing, copy];
    opts.storage.savePresets(next);
    ui.presets = next;
    render();
  }

  async function onDelete(preset: Preset): Promise<void> {
    const outcome = await opts.storage.loadPresets();
    if (destroyed) return;
    const existing = outcome.value ?? [];
    const next = existing.filter((p) => p.id !== preset.id);
    opts.storage.savePresets(next);
    ui.presets = next;
    ui.deleteConfirmId = null;
    render();
  }

  // T8 part 5 (Backlog B1): Save presets to a file. Paste is blocked inside
  // OBS, so moving presets to another computer goes through a file: the
  // same { app, kind, v, exportedAt, presets } envelope the old clipboard
  // export wrote.
  async function onExport(): Promise<void> {
    ui.exportError = null;
    ui.importError = null;
    ui.importFeedback = null;
    const outcome = await opts.storage.loadPresets();
    if (destroyed) return;
    const presets = outcome.value ?? [];
    const envelope: PresetExportEnvelope = {
      app: 'live-counter',
      kind: 'preset-export',
      v: 1,
      exportedAt: new Date().toISOString(),
      presets,
    };
    const json = JSON.stringify(envelope, null, 2);
    try {
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const a = el('a', { href: url, download: PRESETS_FILE_NAME }) as HTMLAnchorElement;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      ui.exportError = 'Could not save the file.';
      render();
      return;
    }
    if (exportConfirmTimer !== null) clearTimeout(exportConfirmTimer);
    ui.exportFeedback = exportSavedLine(presets.length, opts.platform ?? 'windows');
    render();
    exportConfirmTimer = setTimeout(() => {
      ui.exportFeedback = null;
      exportConfirmTimer = null;
      render();
    }, EXPORT_CONFIRM_MS);
  }

  // T8 part 5: Open a file. Reads the chosen file and adds its presets.
  async function onImportFile(file: File): Promise<void> {
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (destroyed) return;
      ui.importError = 'Could not read that file.';
      ui.importFeedback = null;
      render();
      return;
    }
    if (destroyed) return;
    await onImportApply(text);
  }

  // Import is all-or-nothing: the WHOLE pasted array is routed through the
  // exact same validation/migration pipeline every other persisted preset
  // goes through (serializePresets + the engine's loadPresets — the same
  // function DockStorage.loadPresets calls) before a single byte is written.
  // One invalid preset anywhere in the batch rejects the entire import;
  // nothing partial is ever saved.
  async function onImportApply(text: string): Promise<void> {
    ui.importError = null;
    ui.importFeedback = null;
    ui.exportFeedback = null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      ui.importError = 'That file is not a Live Counter presets file.';
      render();
      return;
    }

    if (!isPresetExportEnvelope(parsed)) {
      ui.importError = 'That file is not a Live Counter presets file.';
      render();
      return;
    }

    const loadResult = engineLoadPresets(serializePresets(parsed.presets as Preset[]));
    if (!loadResult.ok) {
      ui.importError = 'One or more presets in that file are not valid, so nothing was added.';
      render();
      return;
    }

    // Fresh fetch immediately before merging — never trust this view's
    // cached `ui.presets` — so a concurrent edit elsewhere is never clobbered
    // (same reasoning as onDuplicate/onDelete above).
    const outcome = await opts.storage.loadPresets();
    if (destroyed) return;
    const existing = outcome.value ?? [];
    const titles = new Set(existing.map((p) => p.title));

    const imported: Preset[] = [];
    for (const candidate of loadResult.value) {
      const title = uniqueTitle(candidate.title, titles);
      titles.add(title);
      imported.push({ ...candidate, id: crypto.randomUUID(), title });
    }

    const next = [...existing, ...imported];
    opts.storage.savePresets(next);
    ui.presets = next;

    if (importConfirmTimer !== null) clearTimeout(importConfirmTimer);
    ui.importFeedback = `${imported.length} ${imported.length === 1 ? 'preset' : 'presets'} added from the file`;
    render();
    importConfirmTimer = setTimeout(() => {
      ui.importFeedback = null;
      importConfirmTimer = null;
      render();
    }, IMPORT_CONFIRM_MS);
  }

  function renderDeleteConfirm(preset: Preset): HTMLElement {
    const box = el('div', { 'data-testid': 'delete-confirm', class: 'confirm-box' });
    box.appendChild(el('span', {}, `Delete "${preset.title}"?`));
    const yes = button('delete-yes', 'Yes, delete');
    yes.addEventListener('click', () => {
      void onDelete(preset);
    });
    const no = button('delete-no', 'Cancel');
    no.addEventListener('click', () => {
      ui.deleteConfirmId = null;
      render();
    });
    box.appendChild(yes);
    box.appendChild(no);
    return box;
  }

  // T8 part 5 (board "Presets"): name, what it says (gold), the range and
  // mode, then Start (Running for the preset the count came from: it still
  // offers Restart or Keep) and ⋯ with Edit, Duplicate and Delete.
  function presetDetail(p: Preset): string {
    const base = `${p.startValue} to ${p.finishValue}, ${p.mode}`;
    if (p.mode !== 'automatic') return base;
    return `${base}, 1 every ${p.intervalSeconds} s`;
  }

  function renderRow(preset: Preset, runningId: string | null): HTMLElement {
    const row = el('li', { 'data-testid': 'preset-row', class: 'preset-row' });
    const line = el('div', { class: 'preset-line' });
    const words = el('div', { class: 'preset-words' });
    words.appendChild(el('span', { class: 'list-row-title preset-name' }, preset.title));
    const t = preset.template ?? '';
    if (t.trim() !== '') words.appendChild(el('span', { class: 'preset-label', 'data-testid': 'preset-label' }, t));
    // Task 2.14: descriptions never render here (kept in the schema only).
    words.appendChild(el('span', { class: 'list-row-meta preset-detail' }, presetDetail(preset)));
    line.appendChild(words);

    const running = runningId === preset.id;
    const start = button('preset-start', running ? 'Running' : 'Start', {
      extraClass: running ? 'preset-go preset-running' : 'preset-go',
    });
    start.addEventListener('click', () => onPresetStart(preset));
    line.appendChild(start);

    const more = button('preset-more', '⋯', { extraClass: 'preset-more' });
    more.setAttribute('aria-label', `More for ${preset.title}`);
    more.setAttribute('aria-expanded', String(ui.menuOpenId === preset.id));
    more.addEventListener('click', () => {
      ui.menuOpenId = ui.menuOpenId === preset.id ? null : preset.id;
      render();
    });
    line.appendChild(more);
    row.appendChild(line);

    if (ui.menuOpenId === preset.id) {
      const menu = el('div', { class: 'preset-menu', role: 'group', 'aria-label': `${preset.title} actions` });
      const load = button('preset-load', 'Edit', { extraClass: 'preset-menu-item' });
      load.addEventListener('click', () => {
        ui.menuOpenId = null;
        opts.onLoadPreset(preset);
      });
      const dup = button('preset-duplicate', 'Duplicate', { extraClass: 'preset-menu-item' });
      dup.addEventListener('click', () => {
        ui.menuOpenId = null;
        void onDuplicate(preset);
      });
      const del = button('preset-delete', 'Delete', { extraClass: 'preset-menu-item preset-menu-danger' });
      del.addEventListener('click', () => {
        ui.menuOpenId = null;
        ui.deleteConfirmId = preset.id;
        render();
      });
      menu.append(load, dup, del);
      row.appendChild(menu);
    }

    if (ui.deleteConfirmId === preset.id) row.appendChild(renderDeleteConfirm(preset));

    return row;
  }

  function renderReplaceConfirm(rc: ReplaceConfirmState): HTMLElement {
    const box = el('div', { 'data-testid': 'preset-replace-confirm', class: 'confirm-box' });
    box.appendChild(
      el(
        'span',
        {},
        `A session is already active. Restart at ${rc.preset.startValue}, or keep the current value (${rc.currentValue})?`,
      ),
    );
    // T8 part 4: this confirm already asks first; on air it also says what
    // viewers will see.
    if (opts.onAir?.onAir()) {
      box.appendChild(
        el(
          'div',
          { 'data-testid': 'replace-on-air', class: 'sheet-warn' },
          opts.onAir.line(`Viewers will see ${rc.currentValue} change to ${rc.preset.startValue} if you restart.`),
        ),
      );
    }
    if (rc.willClamp) {
      const clamped = Math.min(Math.max(rc.currentValue, rc.lo), rc.hi);
      box.appendChild(
        el(
          'div',
          { 'data-testid': 'preset-keep-warning', class: 'field-error' },
          `Current value ${rc.currentValue} is outside the new range ${rc.lo}–${rc.hi} and will be clamped to ${clamped}.`,
        ),
      );
    }
    const restart = button('preset-restart', 'Restart at new start');
    restart.addEventListener('click', () => {
      ui.replaceConfirm = null;
      startFromPreset(rc.preset);
    });
    const keep = button('preset-keep-value', 'Keep current value');
    keep.addEventListener('click', () => {
      ui.replaceConfirm = null;
      startFromPresetKeepValue(rc.preset, rc.currentValue, rc.lo, rc.hi);
    });
    const cancel = button('preset-replace-cancel', 'Cancel');
    cancel.addEventListener('click', () => {
      ui.replaceConfirm = null;
      render();
    });
    box.appendChild(restart);
    box.appendChild(keep);
    box.appendChild(cancel);
    return box;
  }

  function render(): void {
    if (destroyed) return;
    const focusSnapshot = captureFocus(container);
    container.innerHTML = '';

    const root = el('div', { 'data-testid': 'presets-root', class: 'presets-root' });

    const header = el('div', { class: 'presets-header' });
    header.appendChild(el('label', { for: 'presets-search-input', class: 'sr-only' }, 'Search presets'));
    const search = el('input', {
      'data-testid': 'presets-search',
      id: 'presets-search-input',
      type: 'search',
      placeholder: 'Search presets',
    }) as HTMLInputElement;
    search.value = ui.search;
    search.addEventListener('input', () => {
      ui.search = search.value;
      render();
    });
    header.appendChild(search);
    const add = button('presets-new', '+ New', { extraClass: 'btn-outline-gold' });
    add.addEventListener('click', () => opts.onNewPreset?.());
    header.appendChild(add);
    root.appendChild(header);

    if (ui.replaceConfirm) root.appendChild(renderReplaceConfirm(ui.replaceConfirm));

    const runningId = opts.controller.getState().session?.presetId ?? null;
    if (!ui.loaded) {
      root.appendChild(el('div', { class: 'presets-note' }, 'Loading…'));
    } else {
      const needle = ui.search.trim().toLowerCase();
      const filtered = ui.presets.filter((p) => p.title.toLowerCase().includes(needle));
      if (filtered.length === 0) {
        root.appendChild(
          el(
            'div',
            { 'data-testid': 'presets-empty', class: 'presets-note' },
            ui.presets.length === 0 ? 'No presets yet. Press + New to make one.' : 'No presets match that search.',
          ),
        );
      } else {
        const list = el('ul', { 'data-testid': 'presets-list', class: 'presets-list' });
        for (const p of [...filtered].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
          list.appendChild(renderRow(p, runningId));
        }
        root.appendChild(list);
        root.appendChild(el('p', { class: 'presets-note' }, 'Tap Start to begin a preset. Edit, duplicate and delete are under ⋯.'));
      }
    }

    // Moving to another computer: a file both ways (Paste is blocked in OBS).
    const foot = el('div', { class: 'presets-footer' });
    foot.appendChild(el('span', { class: 'presets-foot-label' }, 'Moving to another computer?'));
    const links = el('div', { class: 'presets-foot-links' });
    const exportBtn = button('presets-export', 'Save presets to a file', { extraClass: 'live-link' });
    exportBtn.addEventListener('click', () => {
      void onExport();
    });
    const fileInput = el('input', {
      'data-testid': 'presets-import-file',
      type: 'file',
      accept: '.json,application/json',
      class: 'sr-only',
      tabindex: '-1',
      'aria-hidden': 'true',
    }) as HTMLInputElement;
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (file) void onImportFile(file);
    });
    const importBtn = button('presets-import', 'Open a file', { extraClass: 'live-link' });
    importBtn.addEventListener('click', () => fileInput.click());
    links.append(exportBtn, importBtn, fileInput);
    foot.appendChild(links);
    if (ui.exportFeedback) foot.appendChild(el('div', { 'data-testid': 'export-confirm', class: 'copy-confirm' }, ui.exportFeedback));
    if (ui.exportError) foot.appendChild(el('div', { 'data-testid': 'export-error', class: 'field-error' }, ui.exportError));
    if (ui.importError) foot.appendChild(el('div', { 'data-testid': 'import-error', class: 'field-error' }, ui.importError));
    if (ui.importFeedback) foot.appendChild(el('div', { 'data-testid': 'import-confirm', class: 'copy-confirm' }, ui.importFeedback));
    root.appendChild(foot);

    container.appendChild(root);
    restoreFocus(container, focusSnapshot);
  }

  void refresh();

  return {
    destroy(): void {
      destroyed = true;
      if (exportConfirmTimer !== null) clearTimeout(exportConfirmTimer);
      if (importConfirmTimer !== null) clearTimeout(importConfirmTimer);
      // Parity with diagnostics.ts's destroy (contracts:presets-destroy-no-
      // clear): boot() destroys this view and remounts a fresh one into the
      // SAME pane, but the replacement's first render() only lands after its
      // async loadPresets() resolves. Until then the OLD, fully-wired rows
      // (preset-load / preset-start / preset-delete, all closed over a
      // disposed controller) stayed clickable. Clearing here means the pane
      // is empty for that window instead of misleadingly live.
      container.innerHTML = '';
    },
    refresh(): void {
      void refresh();
    },
  };
}
