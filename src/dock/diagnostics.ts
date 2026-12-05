// Diagnostics view (Task 2.8) — connection checklist, the Settings form
// (moved here from Task 2.5's always-visible minimal row — see main.ts's
// module doc comment), overlay/dock URL generators, and the event log
// viewer. Mounted as the fourth tab pane ("Diagnostics").
//
// Rendering strategy DIFFERS from live.ts/setup.ts/presets.ts's "rebuild the
// whole subtree on every change, capture/restore focus around it" pattern:
// this view's DOM is built ONCE at mount time and never torn down while
// mounted. A periodic 2s poll (plus an explicit refresh() the shell calls on
// tab activation) only ever mutates the specific text/attributes/values that
// changed — the settings <input> elements are never recreated — so an
// operator mid-keystroke in the port/password fields can never be
// interrupted by the timer. This is simpler than live.ts's capture/restore
// dance because there is no reason here to ever tear down the static
// structure at all (per the brief: "targeted DOM updates only ... no full-
// container rebuild from timers"). The one exception is the event log:
// `updateLog()` skips its own rebuild entirely (leaving the existing DOM,
// and therefore any operator text selection inside it, untouched) whenever
// the current document selection intersects `diag-log` — see `updateLog()`
// below.
import type { OnAirConfirm } from './on-air-confirm.js';
import type { ObsWsClient } from '../protocol/obsws-client.js';
import type { Bus, BusMessage } from '../protocol/bus.js';
import type { DockStorage, DockSettings } from '../protocol/persistence.js';
import { VERSION } from '../shared/version.js';
// Task 2.19 — CLIPBOARD_BLOCKED_TEXT and pasteIntoField now live in
// clipboard-keys.ts (the single home shared with the new keyboard-clipboard
// handler and presets.ts's import-paste, replacing what used to be two
// independent copies of the same string). Fix wave (review, M-9): this
// file's own re-export of both names is gone — live.ts (the only other
// consumer) now imports directly from clipboard-keys.ts instead of
// indirecting through this module's settings-paste-only usage of them.
import { CLIPBOARD_BLOCKED_TEXT, pasteIntoField } from './clipboard-keys.js';
import { el, button, parsePort, DEFAULT_WS_PORT } from './views/dom.js';
import { connectionSourceLine } from './installer-config.js';

export interface DiagnosticsViewHandle {
  destroy(): void;
  /** Forces an immediate checklist + log + URL refresh (main.ts calls this on tab activation). */
  refresh(): void;
}

export interface MountDiagnosticsViewOptions {
  /** T8 part 4: says what viewers will see when Reset everything runs on air. */
  onAir?: OnAirConfirm;
  client: ObsWsClient;
  bus: Bus;
  storage: DockStorage;
  /** The settings this controller/client stack is CURRENTLY connected with — seeds the form. */
  initialSettings: DockSettings;
  /**
   * Persists + triggers a full reconnect via main.ts's existing boot() path.
   * Task 3.0 (carry-forward fix wave) — returns a refusal note to show
   * instead (e.g. "Reset in progress — try again in a moment") when main.ts
   * declined to act on it, or `null` on the normal, accepted path.
   */
  onSaveSettings: (port: number, password: string) => string | null;
  /**
   * Task 2.14, hardened per fix-wave review — owns the ENTIRE guarded
   * "Reset everything" sequence (this view only shows the confirm/cancel
   * UI): disposes the OLD controller/timer/heartbeat FIRST (so nothing can
   * write a fresh session back mid-clear), clears every `lc.*` localStorage
   * key, awaits the persistent-data mirror clear, then re-boots the dock
   * through main.ts's existing `boot()` path — never `location.reload()`,
   * since Playwright cannot drive a real page navigation from inside the
   * page it just reloaded. Moved out of this view entirely (previously did
   * the local clear itself via a bare `window.localStorage` reach) because
   * only main.ts holds the references needed to stop the OLD stack before
   * touching storage at all.
   */
  onResetAll: () => Promise<void>;
  /** True for the ONE mount right after a reset-all reboot — shows the one-time confirmation banner, then behaves exactly like any other mount. */
  justReset?: boolean;
  /** Overrides the 10s "overlay seen" threshold (test seam, mirrors mountLiveView's `overlaySilenceMs`). */
  overlaySilenceMs?: number;
  /** Overrides the 2s checklist/log poll interval (test seam — must stay well below `overlaySilenceMs` for the "ok" window to be observable at all). */
  refreshMs?: number;
  /**
   * Task 3.1 — the timestamp (`Date.now()` epoch ms) of the last valid
   * hotkey-bridge payload this boot has seen (including a `hello`
   * heartbeat), or `null` if none yet. A live getter, not a snapshot: main.ts
   * hands in a closure over its own `bridgeLastSeenAt`, re-read on every
   * checklist poll tick.
   */
  bridgeSeenAt: () => number | null;
  /** Overrides the 90s hotkeys-row staleness threshold (test seam, mirrors `overlaySilenceMs`). */
  hotkeyStaleMs?: number;
  /**
   * T8: called after every checklist update with how many checks need the
   * operator (rows in 'warn' or 'fail'). main.ts shows the dot on the Status
   * tab from it, so the dot and the rows can never disagree.
   */
  onChecksChange?: (toCheck: number) => void;
}

export type RowState = 'ok' | 'warn' | 'fail' | 'neutral';

const DEFAULT_REFRESH_MS = 2000;
const DEFAULT_OVERLAY_SILENCE_MS = 10_000;
// Task 3.1 (brief: "the 90s threshold a named constant") — how long the
// hotkeys row stays 'ok' after the last valid bridge payload before flipping
// to 'warn'. The Lua script's own hello beat fires every 30s (HELLO_INTERVAL_
// MS in counter-hotkeys.lua), so 90s tolerates up to two missed beats (a slow
// OBS tick, a brief script reload) before treating the bridge as genuinely
// silent.
const DEFAULT_HOTKEY_STALE_MS = 90_000;
const COPY_CONFIRM_MS = 1500;
const PROBE_KEY = 'lc.diag-probe.v1';
const LOG_TAIL = 100;

const WS_CONNECTED_TEXT = 'Connected to OBS';
const WS_UNREACHABLE_TEXT = 'OBS WebSocket unreachable. Tools → WebSocket Server Settings → Enable, then check the port.';
const WS_WRONG_PASSWORD_TEXT =
  'Wrong password. Tools → WebSocket Server Settings → Show Connect Info, then update it in Settings below.';
const OVERLAY_SEEN_TEXT = 'Overlay connected';
const OVERLAY_NOT_SEEN_TEXT =
  'Overlay not seen. Add the overlay Browser Source (copy its URL below) or check that its scene is loaded.';
// Task 2.13 — the direct panel<->overlay transport's own row. Always
// suffixed with the SAME help text (item 5 of the brief: "document that in
// the row's help text") regardless of which transports are currently up,
// since persistence/LIVE/add-overlay's dependency on obs-websocket doesn't
// change with the transport's own state.
const TRANSPORT_LABEL = 'Panel ↔ overlay';
const TRANSPORT_HELP_TEXT =
  'Session persistence, LIVE status, Add overlay to scene, keyboard shortcuts and Stream Deck still require the OBS WebSocket connection.';
// Task 3.1 — the hotkey bridge's three real states, driven by
// `bridgeSeenAt()` (main.ts's `bridgeLastSeenAt` closure, updated by
// installHotkeyBridge's `onBridgeSeen` on every valid payload including the
// Lua script's own 30s `hello` heartbeat — see hotkey-bridge.ts): never seen
// this boot -> neutral (nothing to report yet, not a failure); seen recently
// -> ok; seen once but gone quiet -> warn (the script may have been removed,
// or OBS's Scripts list reloaded without it).
const HOTKEYS_NEVER_SEEN_TEXT =
  'Hotkey bridge not seen yet. If the script is missing, add counter-hotkeys.lua in Tools → Scripts. The keys come pre-set; change them in Settings → Hotkeys.';
// Hotkey presses reach the dock only as obs-websocket events (Lua script ->
// the channel input's settings -> InputSettingsChanged), so with no
// connection the install hint above would point at the wrong fix.
const HOTKEYS_NEEDS_WS_TEXT = 'Keyboard shortcuts need the OBS connection above';
const HOTKEYS_OK_TEXT = 'Hotkey bridge connected';
const HOTKEYS_WARN_TEXT = 'Hotkey bridge silent. Was the script removed, or were OBS Scripts reloaded?';
const STORAGE_OK_TEXT = 'Local storage is writable';
const STORAGE_FAIL_TEXT =
  'Local storage write failed. Settings and session may not be saved. Check browser storage permissions/quota.';
// --- Task 2.14: Reset everything (PRD §9, AC 26) --------------------------
// Operator feedback drove the Setup redesign this task otherwise belongs to,
// but the guarded reset lives here (Diagnostics already owns "connection
// checklist, settings, overlay/dock URLs, event log, reset" per PRD §9).
// `RESET_ALL_WARNING_TEXT` names EXACTLY what the confirm is about to
// destroy — every `lc.*` localStorage key (settings, presets, session,
// snapshot, the session's persisted presentation, log, quarantine records,
// the local-bus transport key) plus the persistent-data mirror when
// connected — never a vague "are you sure?". The copy stays operator-facing
// (the presentation record is the running session's own look, not a separate
// thing an operator would think to look for), while `clearAllLocal()`
// enumerates keys rather than listing them, so a new key like
// `lc.presentation.v1` is covered the day it lands.
export const RESET_ALL_WARNING_TEXT =
  'This permanently deletes every setting, preset, session, snapshot, and log entry stored on this device, plus the mirrored backup on OBS if connected. This cannot be undone.';
// Brief's exact confirm text, shown once the reboot (through main.ts's
// existing boot() path, never location.reload()) has landed back on
// first-run state.
export const RESET_ALL_DONE_TEXT = 'Everything cleared. The dock is back to first-run.';
// Review fold-in (L4 / AC 23, "a clipboard denial surfaces the select-to-copy
// fallback rather than a false success") — the WRITE-side counterpart of
// CLIPBOARD_BLOCKED_TEXT above. Shown next to whichever Copy button was
// denied, with that button's source text selected so the operator's own
// Cmd/Ctrl+C still works.
export const COPY_BLOCKED_TEXT = 'Copy blocked. Select the highlighted text and copy it manually.';

// --- Task 2.12: one-card connect + add-overlay-to-scene -------------------
// Driver: operator feedback after testing in real OBS — 6 manual steps
// (copy password, paste, connect websocket server, go to diagnostics, copy
// overlay URL, add a Browser Source by hand) collapse to one paste + two
// clicks. This module owns the shared, non-duplicated logic both the
// Diagnostics tab's own button and the Live tab's Connect-card/empty-state
// mirror call into (controller clarification: "one implementation, two
// entry points").
const ADD_OVERLAY_BASE_NAME = 'Live Counter Overlay';
const OVERLAY_URL_MARKER = 'overlay.html';
const BROWSER_SOURCE_KIND = 'browser_source';
// obs-websocket's real code for "a source already exists by that name" —
// the mock (tests/helpers/mock-obsws.ts) rejects CreateInput with exactly
// this code on a genuine name collision, so checking for it in the request's
// rejected Error message (ObsWsClient.request() has no structured error
// shape) distinguishes "try the next suffix" from "give up and surface
// add-overlay-error". Gate fix wave (F5): matched against the STRUCTURED
// prefix ObsWsClient formats (`request failed with code <n>: <comment>`), not
// as a bare substring — a comment that merely happens to contain "601" (a
// port, a dimension, a source name echoed back by OBS) used to misclassify an
// arbitrary CreateInput failure as a name collision and burn all 50 suffix
// retries before surfacing an opaque error instead of the real one.
const NAME_TAKEN_CODE_MATCH = 'code 601';
// Guards against a pathological/looping server response — no real scene
// will ever have this many same-prefixed inputs.
const MAX_NAME_SUFFIX_ATTEMPTS = 50;

export const ADD_OVERLAY_CREATE_LABEL = 'Add overlay to my scene';
export const ADD_OVERLAY_FIX_LABEL = 'Fix overlay settings';
export const ADD_OVERLAY_ATTACH_LABEL = 'Add overlay to this scene';
// Neutral, non-committal label for every state in which the dock does not yet
// know what clicking would do (scan in flight, scan inconclusive) — gate fix
// wave, Ruling A item 1: the button must never read "Add overlay to my scene"
// before the scan has actually established that nothing is there.
export const ADD_OVERLAY_CHECKING_LABEL = 'Checking your scene…';
export const ADD_OVERLAY_SCAN_FAILED_TEXT =
  "Couldn't check your scene for an existing overlay, so nothing was changed. Retry, or check the OBS connection.";
export const ADD_OVERLAY_STALE_TEXT =
  'Your OBS scenes changed while this was open, so nothing was changed. The button now shows what to do next.';
// Ruling B: what the button writes into the scene collection carries NO
// credentials, so the operator's websocket password never lands in
// (or gets shared with) a scene-collection JSON.
export const ADD_OVERLAY_URL_NOTE =
  'Writes a password-free overlay URL. Your WebSocket password is never saved into the scene collection.';

export type AddOverlayResult =
  | { ok: true; action: 'created' | 'updated' | 'attached'; sceneName: string; inputName: string }
  | { ok: false; message: string };

/** What clicking the button would do, decided by the scan BEFORE the first click (Ruling A). */
export type OverlayIntent = 'create' | 'fix' | 'attach';

/**
 * Outcome of the scene-aware detection scan (Ruling A item 2). `sceneName` is
 * always the CURRENT PROGRAM scene — the only scene this feature ever writes
 * to.
 *
 *  - `none`        — no overlay browser_source anywhere in the collection.
 *  - `in-scene`    — an overlay exists AND is an item of the program scene.
 *  - `other-scene` — an overlay exists but is NOT an item of the program
 *                    scene (`otherSceneName` names where it actually is, when
 *                    that could be determined).
 *  - `unknown`     — the scan could not be completed (F6). Deliberately NOT
 *                    collapsed into `none`: acting on a half-read scene is
 *                    exactly how a second "Live Counter Overlay 2" gets
 *                    created in a live scene.
 */
export type OverlayScan =
  | { status: 'none'; sceneName: string; baseWidth: number; baseHeight: number; allMatches: string[] }
  | {
      status: 'in-scene';
      sceneName: string;
      inputName: string;
      baseWidth: number;
      baseHeight: number;
      allMatches: string[];
      /** Task 3.4 (AC 29) — one plain string per mismatch against the recommended Browser Source settings; empty means all-clear. */
      settingsIssues: string[];
      /** Task 3.4 — this scene item's eye state (`sceneItemEnabled`); null only if it could not be determined. */
      eyeEnabled: boolean | null;
      /** Task 3.4 — the source's CURRENT settings URL (before any Fix), so the Fix confirmation can tell whether it carries the websocket password. */
      currentUrl: string;
      /** T2: true when `currentUrl` is in a different folder from this dock (an old copy, for example the manual install's folder after the installer moved Live Counter). */
      pointsElsewhere: boolean;
    }
  | {
      status: 'other-scene';
      sceneName: string;
      inputName: string;
      otherSceneName: string | null;
      baseWidth: number;
      baseHeight: number;
      allMatches: string[];
    }
  | { status: 'unknown'; message: string };

interface InputListEntry {
  inputName: string;
  inputKind: string;
}

interface SceneItemEntry {
  sourceName: string;
  /** Task 3.4 — obs-websocket's own field name; a scene item's "eye" toggle in the OBS UI. */
  sceneItemEnabled: boolean;
}

/** Task 3.4 — the exactly-five checks (locked, AC 29): width/height must match the base canvas, `shutdown`/`restart_when_active` must be false (absent counts as false — OBS omits both on a freshly-created source), and a custom fps below 30 warns. Each issue is one plain string naming the expected value. */
const SHUTDOWN_LABEL = 'Shutdown source when not visible';
const RESTART_LABEL = 'Refresh browser when scene becomes active';
const MIN_RECOMMENDED_FPS = 30;

function computeSettingsIssues(settings: Record<string, unknown>, baseWidth: number, baseHeight: number): string[] {
  const issues: string[] = [];
  const width = Number(settings.width);
  if (width !== baseWidth) issues.push(`width ${width}, expected ${baseWidth}`);
  const height = Number(settings.height);
  if (height !== baseHeight) issues.push(`height ${height}, expected ${baseHeight}`);
  if (settings.shutdown === true) issues.push(`"${SHUTDOWN_LABEL}" is on, expected off`);
  if (settings.restart_when_active === true) issues.push(`"${RESTART_LABEL}" is on, expected off`);
  if (settings.fps_custom === true) {
    const fps = Number(settings.fps);
    if (fps < MIN_RECOMMENDED_FPS) issues.push(`fps ${fps}, expected ${MIN_RECOMMENDED_FPS} or higher`);
  }
  return issues;
}

// Task 3.4 (AC 30) — shown whenever more than one browser_source anywhere in
// the collection matches the overlay URL: LIVE detection (Task 3.2's
// overlaySourceNames) assumes exactly one, so a second copy makes that
// tracking ambiguous even though add-overlay itself only ever touches the
// program scene's own match.
// T4a V1: plain words; "ones" once there are three or more copies.
function multiSourceWarningFor(matches: string[]): string | null {
  if (matches.length <= 1) return null;
  const extra = matches.length === 2 ? 'Delete the extra one' : 'Delete the extra ones';
  return `The overlay is in ${matches.length} sources: ${matches.join(', ')}. ${extra} so LIVE shows correctly.`;
}

// T2 (improvement review INSTALL-5, T1 Q4): shown when the in-scene overlay
// source's URL is in a different folder from this dock. The installer moves
// Live Counter into obs-studio/live-counter/ but leaves Browser Sources alone
// (the scene stays the operator's choice), so an existing overlay keeps
// pointing at the old copy until the operator clicks Fix overlay settings.
export const OVERLAY_OLD_COPY_TEXT = 'The overlay points at an old copy of Live Counter.';

/**
 * T2: whether an overlay source URL lives in a different folder from the
 * dock at `dockUrl`. Compares the folder only (file name, query and hash
 * ignored), percent-decoded and case-insensitive, because both macOS and
 * Windows treat paths that differ only in case as the same folder, and OBS
 * keeps whatever spelling was pasted. A URL that cannot be parsed is never
 * flagged: the note must not appear on a guess.
 */
export function overlayPointsElsewhere(sourceUrl: string, dockUrl: string): boolean {
  let source: URL;
  let dock: URL;
  try {
    source = new URL(sourceUrl);
    dock = new URL(dockUrl);
  } catch {
    return false;
  }
  const folder = (u: URL): string => {
    const dir = new URL('.', u);
    let pathname = dir.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // A stray % in a hand-typed URL: compare it as written.
    }
    return `${dir.protocol}//${dir.host}${pathname}`.toLowerCase();
  };
  return folder(source) !== folder(dock);
}

// Task 3.4 — exact copy for the in-scene source's eye toggle being off
// (`sceneItemEnabled === false`): the source is configured but invisible in
// THIS scene, which would otherwise look like "nothing is wrong" everywhere
// else in the checklist.
export const OVERLAY_EYE_OFF_TEXT = "The source's eye is off in this scene (hidden in OBS)";

interface SceneListEntry {
  sceneName: string;
}

function isNameTakenError(err: unknown): boolean {
  return err instanceof Error && err.message.includes(NAME_TAKEN_CODE_MATCH);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Review fix (Critical 1): Diagnostics' own `add-overlay` button and the
// Live tab's `live-add-overlay` mirror both ultimately call
// `runAddOverlay` against the SAME OBS scene, but each view previously
// tracked its own "in flight" flag independently. Reachable sequence: click
// Add overlay on Diagnostics, switch to Live before the scan resolves, click
// the mirror too — both saw no existing overlay and both issued
// `CreateInput`, the second colliding into a genuine duplicate ("Live
// Counter Overlay 2") in the live scene. `addOverlayInFlight` is a
// module-level single-flight lock: a call made while one is already running
// returns THAT SAME promise instead of starting a second pass, so every
// caller — regardless of which button triggered it — observes the identical
// outcome and only one request sequence ever reaches OBS.
let addOverlayInFlight: Promise<AddOverlayResult> | null = null;
const addOverlayBusyListeners = new Set<(busy: boolean) => void>();

function setAddOverlayBusy(busy: boolean): void {
  for (const fn of addOverlayBusyListeners) fn(busy);
}

/** Whether a scan/create/update triggered from EITHER entry point is currently in flight — lets a view disable its OWN button even when the other view is the one that actually clicked (see onAddOverlayBusyChange). */
export function isAddOverlayBusy(): boolean {
  return addOverlayInFlight !== null;
}

/**
 * Fires synchronously on every busy-state transition (true when a call
 * starts, false when it settles) — the other half of the Critical-1 fix:
 * without this, only the view that was actually clicked would disable its
 * button, leaving the OTHER entry point clickable for the exact window the
 * shared lock exists to close.
 */
export function onAddOverlayBusyChange(fn: (busy: boolean) => void): () => void {
  addOverlayBusyListeners.add(fn);
  return () => {
    addOverlayBusyListeners.delete(fn);
  };
}

// --- Ruling A: shared, scene-aware detection scan -------------------------
// The scan result is module state rather than per-view state for the same
// reason `addOverlayInFlight` is: BOTH entry points (Diagnostics'
// `add-overlay` and the Live tab's `live-add-overlay` mirror) must show the
// SAME truthful verb at the same time, and re-scanning per view would double
// every request for no gain. Keyed on the client instance so a settings-save
// reconnect (main.ts's boot() builds a whole new client) can never leave the
// previous connection's verdict on screen — `getOverlayScan()` returns null
// for any other client, which renders as the neutral "checking" state.
let scanClient: ObsWsClient | null = null;
let overlayScan: OverlayScan | null = null;
let overlayScanInFlight: Promise<OverlayScan> | null = null;
const overlayScanListeners = new Set<() => void>();

function notifyOverlayScan(): void {
  for (const fn of [...overlayScanListeners]) fn();
}

/** The last completed scan for THIS client, or null when none has completed yet (never scanned, not identified, or a different client's result). */
export function getOverlayScan(client: ObsWsClient): OverlayScan | null {
  return scanClient === client ? overlayScan : null;
}

/** Fires on every scan-state transition (started, completed, invalidated) so both entry points re-derive their button label from one source. */
export function onOverlayScanChange(fn: () => void): () => void {
  overlayScanListeners.add(fn);
  return () => {
    overlayScanListeners.delete(fn);
  };
}

/**
 * Runs the detection scan and publishes the result (Ruling A item 1: called
 * at mount, on every `identified`, and on Diagnostics' `refresh()`, so the
 * button's verb is truthful BEFORE the first click). Coalesced: concurrent
 * callers share one pass. Resolves null — and clears any stale verdict —
 * while the client is not identified, since nothing can be scanned then.
 */
export function refreshOverlayScan(client: ObsWsClient): Promise<OverlayScan | null> {
  if (scanClient !== client) {
    scanClient = client;
    overlayScan = null;
    overlayScanInFlight = null;
    notifyOverlayScan();
  }
  if (client.state !== 'identified') {
    if (overlayScan !== null) {
      overlayScan = null;
      notifyOverlayScan();
    }
    return Promise.resolve(null);
  }
  if (overlayScanInFlight !== null) return overlayScanInFlight;
  let run: Promise<OverlayScan>;
  run = performOverlayScan(client)
    .then((result) => {
      publishScan(client, result);
      return result;
    })
    .finally(() => {
      if (overlayScanInFlight === run) {
        overlayScanInFlight = null;
        notifyOverlayScan();
      }
    });
  overlayScanInFlight = run;
  notifyOverlayScan();
  return run;
}

/** True while a detection scan is on the wire — views render the neutral "checking" label and keep the button disabled. */
export function isOverlayScanInFlight(): boolean {
  return overlayScanInFlight !== null;
}

function publishScan(client: ObsWsClient, result: OverlayScan): void {
  if (scanClient !== client) return;
  overlayScan = result;
  notifyOverlayScan();
}

async function sceneItemEntries(client: ObsWsClient, sceneName: string): Promise<SceneItemEntry[]> {
  const resp = await client.request('GetSceneItemList', { sceneName });
  const items = (resp.sceneItems ?? []) as Array<{ sourceName: unknown; sceneItemEnabled?: unknown }>;
  return items.map((item) => ({
    sourceName: String(item.sourceName),
    // A missing/non-boolean value (only possible against a mock or a future
    // API change) defaults to visible rather than silently claiming "eye
    // off" for a source nothing has actually reported hidden.
    sceneItemEnabled: item.sceneItemEnabled !== false,
  }));
}

async function sceneItemSourceNames(client: ObsWsClient, sceneName: string): Promise<string[]> {
  return (await sceneItemEntries(client, sceneName)).map((item) => item.sourceName);
}

/**
 * Best-effort "which OTHER scene is this source sitting in?" — purely for the
 * operator-facing note. A failure anywhere here degrades to `null` ("another
 * scene") rather than poisoning the scan: the decision that matters (is it in
 * the PROGRAM scene?) has already been answered by the time this runs.
 */
async function findSceneContaining(client: ObsWsClient, inputName: string, exceptScene: string): Promise<string | null> {
  try {
    const resp = await client.request('GetSceneList');
    const scenes = (resp.scenes ?? []) as SceneListEntry[];
    for (const scene of scenes) {
      const name = String(scene.sceneName);
      if (name === exceptScene) continue;
      try {
        if ((await sceneItemSourceNames(client, name)).includes(inputName)) return name;
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** The one predicate that decides "is this a Live Counter overlay?" (matched by SETTINGS URL, not by name — see performOverlayScan's own doc comment) — reused by both the scan below and overlaySourceNames() (Task 3.2) so the two can never disagree about what counts as an overlay input. */
function isOverlayUrl(url: string): boolean {
  return url.includes(OVERLAY_URL_MARKER);
}

/** Task 3.4 — one matched browser_source's name AND its current settings (needed for the settings-mismatch diagnostic and the Fix-confirm password check), so a second `GetInputSettings` round trip is never needed once the match is found. */
interface OverlayMatch {
  inputName: string;
  settings: Record<string, unknown>;
}

/**
 * Every `browser_source` input (from a `GetInputList` result already in
 * hand) whose settings URL matches the overlay. `null` signals a per-input
 * `GetInputSettings` failure (Gate fix wave F6) — a half-read scene is
 * inconclusive, not "no matches" — so a genuine empty match list and an
 * inconclusive scan stay distinguishable to callers.
 */
async function matchingOverlayInputs(client: ObsWsClient, inputs: InputListEntry[]): Promise<OverlayMatch[] | null> {
  const matches: OverlayMatch[] = [];
  for (const input of inputs) {
    if (input.inputKind !== BROWSER_SOURCE_KIND) continue;
    let settingsResp: Record<string, unknown>;
    try {
      settingsResp = await client.request('GetInputSettings', { inputName: input.inputName });
    } catch {
      return null;
    }
    const settings = (settingsResp.inputSettings as Record<string, unknown> | undefined) ?? {};
    const existingUrl = String(settings.url ?? '');
    if (isOverlayUrl(existingUrl)) matches.push({ inputName: input.inputName, settings });
  }
  return matches;
}

/**
 * Task 3.2 — every browser_source input in the collection whose settings URL
 * matches the overlay (the SAME match rule performOverlayScan uses, via
 * `matchingOverlayInputs`), scene membership aside: this feeds the LIVE
 * status tracker's ws layer (`LiveStatusTracker.setSourceNames`), which
 * cares about every matching source regardless of which scene it currently
 * sits in, not just the current program scene the add-overlay flow itself
 * only ever writes to. Read-only, and never throws — main.ts calls this
 * unprompted on identify and on a periodic poll, so it must never produce an
 * unhandled rejection.
 *
 * Gate fix wave (M-1) — resolves `null` on a genuine request FAILURE
 * (`GetInputList` rejecting, or `matchingOverlayInputs` itself returning
 * `null` for a half-read scene — see its own doc comment: a per-input
 * `GetInputSettings` failure is inconclusive, not "no matches"), distinct
 * from `[]` (a real, successful "nothing matched" answer — e.g. no
 * browser_source inputs exist at all). Before this, both cases collapsed
 * into the same `[]`, and main.ts fed that straight into
 * `LiveStatusTracker.setSourceNames([])` — a transient failure (a single
 * dropped request during OBS's own connection scene-collection load, say)
 * wiped the tracker's ws-layer name list for up to this poll's own interval
 * (~30 s), even though the overlay source never actually stopped existing.
 * Callers that only care about the final name list on success (main.ts) skip
 * the `setSourceNames` call entirely on `null`, keeping whatever names were
 * already known instead of silently blanking them.
 */
export async function overlaySourceNames(client: ObsWsClient): Promise<string[] | null> {
  try {
    const listResp = await client.request('GetInputList');
    const inputs = (listResp.inputs ?? []) as InputListEntry[];
    const matches = await matchingOverlayInputs(client, inputs);
    if (matches === null) return null;
    return matches.map((m) => m.inputName);
  } catch {
    return null;
  }
}

/**
 * Scene-AWARE detection (Ruling A item 2). obs-websocket v5's `GetInputList`
 * is scene-collection-global — it says nothing about which scene an input is
 * actually rendered in — so membership is established separately, via
 * `GetSceneItemList` on the current program scene. Overlays are matched by
 * their SETTINGS URL, not by name, so one the operator added by hand under
 * any name is still found.
 */
async function performOverlayScan(client: ObsWsClient): Promise<OverlayScan> {
  try {
    const videoSettings = await client.request('GetVideoSettings');
    const baseWidth = Number(videoSettings.baseWidth);
    const baseHeight = Number(videoSettings.baseHeight);

    const sceneResp = await client.request('GetCurrentProgramScene');
    const sceneName = String(sceneResp.currentProgramSceneName);

    const listResp = await client.request('GetInputList');
    const inputs = (listResp.inputs ?? []) as InputListEntry[];

    // Gate fix wave (F6): a per-input GetInputSettings failure used to be
    // skipped and the scan carried on — but if the failing input IS the real
    // overlay, "carry on" means detection misses it, CreateInput collides on
    // the name, and the suffix retry puts a genuine duplicate "Live Counter
    // Overlay 2" into a LIVE scene. A half-read scene is now inconclusive:
    // the button disables and offers a retry instead.
    const matches = await matchingOverlayInputs(client, inputs);
    if (matches === null) return { status: 'unknown', message: ADD_OVERLAY_SCAN_FAILED_TEXT };
    // Task 3.4 (AC 30) — every matching input's name, regardless of scene
    // membership, feeds the multi-source warning below.
    const allMatches = matches.map((m) => m.inputName);

    if (matches.length === 0) return { status: 'none', sceneName, baseWidth, baseHeight, allMatches };

    const programItems = await sceneItemEntries(client, sceneName);
    const inProgramMatch = matches.find((m) => programItems.some((item) => item.sourceName === m.inputName));
    if (inProgramMatch !== undefined) {
      const sceneItem = programItems.find((item) => item.sourceName === inProgramMatch.inputName);
      const currentUrl = String(inProgramMatch.settings.url ?? '');
      return {
        status: 'in-scene',
        sceneName,
        inputName: inProgramMatch.inputName,
        baseWidth,
        baseHeight,
        allMatches,
        settingsIssues: computeSettingsIssues(inProgramMatch.settings, baseWidth, baseHeight),
        eyeEnabled: sceneItem ? sceneItem.sceneItemEnabled : null,
        currentUrl,
        pointsElsewhere: overlayPointsElsewhere(currentUrl, location.href),
      };
    }

    const inputName = (matches[0] as OverlayMatch).inputName;
    const otherSceneName = await findSceneContaining(client, inputName, sceneName);
    return { status: 'other-scene', sceneName, inputName, otherSceneName, baseWidth, baseHeight, allMatches };
  } catch (err) {
    return { status: 'unknown', message: errorText(err) };
  }
}

// --- Ruling A: the three actions ------------------------------------------

export interface AddOverlayButtonState {
  label: string;
  disabled: boolean;
  /** What a click would do — null whenever the dock does not yet know (not connected, scan in flight, scan inconclusive). */
  intent: OverlayIntent | null;
  /** Operator-facing note naming where an existing overlay already is (the `attach` case). */
  note: string | null;
  /** Whether to offer an explicit re-scan control (F6's inconclusive branch). */
  retry: boolean;
  retryMessage: string | null;
  /** Task 3.4 (AC 29) — the in-scene source's settings mismatches, one plain string each; empty when all-clear or there is no in-scene source. */
  settingsIssues: string[];
  /** Task 3.4 — true only when there IS an in-scene source and its scene item's eye is off. */
  eyeOff: boolean;
  /** Task 3.4 (AC 30) — set whenever more than one overlay-matching browser_source exists anywhere in the collection, naming every one. */
  multiSourceWarning: string | null;
  /** T2: true only when there IS an in-scene source and its URL is in another folder (`OVERLAY_OLD_COPY_TEXT`); Fix repoints it. */
  oldCopy: boolean;
}

/**
 * Single source of truth for BOTH entry points' button rendering, so the two
 * can never disagree about what a click is about to do. Derives everything
 * from the shared scan + the shared busy lock — no per-view "hasOverlay" flag
 * that starts life as a guess (the gate finding's misleading-label root
 * cause).
 */
export function addOverlayButtonState(client: ObsWsClient): AddOverlayButtonState {
  // Not `as const`: settingsIssues (a genuine string[], not a fixed tuple)
  // would otherwise infer as `readonly []`, incompatible with the mutable
  // `string[]` AddOverlayButtonState.settingsIssues elsewhere returns.
  const neutral: AddOverlayButtonState = {
    label: ADD_OVERLAY_CHECKING_LABEL,
    disabled: true,
    intent: null,
    note: null,
    retry: false,
    retryMessage: null,
    settingsIssues: [],
    eyeOff: false,
    multiSourceWarning: null,
    oldCopy: false,
  };
  if (client.state !== 'identified') {
    // Nothing can be scanned, and nothing can be clicked either — the label
    // stays neutral rather than promising an addition it has not verified.
    return { ...neutral };
  }
  const scan = getOverlayScan(client);
  if (scan === null) return { ...neutral };
  if (scan.status === 'unknown') {
    return { ...neutral, retry: true, retryMessage: scan.message };
  }
  const busy = isAddOverlayBusy() || isOverlayScanInFlight();
  // Task 3.4 (AC 30) — every non-unknown status carries `allMatches`, so this
  // is computed once and reused regardless of which case below fires.
  const multiSourceWarning = multiSourceWarningFor(scan.allMatches);
  switch (scan.status) {
    case 'none':
      return {
        label: ADD_OVERLAY_CREATE_LABEL,
        disabled: busy,
        intent: 'create',
        note: null,
        retry: false,
        retryMessage: null,
        settingsIssues: [],
        eyeOff: false,
        multiSourceWarning,
        oldCopy: false,
      };
    case 'in-scene':
      return {
        label: ADD_OVERLAY_FIX_LABEL,
        disabled: busy,
        intent: 'fix',
        note: null,
        retry: false,
        retryMessage: null,
        settingsIssues: scan.settingsIssues,
        eyeOff: scan.eyeEnabled === false,
        multiSourceWarning,
        oldCopy: scan.pointsElsewhere,
      };
    case 'other-scene':
    default:
      return {
        label: ADD_OVERLAY_ATTACH_LABEL,
        disabled: busy,
        intent: 'attach',
        note:
          scan.otherSceneName !== null
            ? `An overlay already exists in '${scan.otherSceneName}'. This adds that same source to '${scan.sceneName}'.`
            : `An overlay already exists in another scene. This adds that same source to '${scan.sceneName}'.`,
        retry: false,
        retryMessage: null,
        settingsIssues: [],
        eyeOff: false,
        multiSourceWarning,
        oldCopy: false,
      };
  }
}

// Task 3.4 (Phase 2 deferred) — appended to the Fix confirmation whenever the
// URL about to be REPLACED carries `pw=`: an operator who once pasted the
// credentialed manual-copy URL into a hand-added Browser Source (rather than
// using the password-free add-overlay write) is about to lose that password
// from the scene collection — worth a heads-up, since the replacement is
// otherwise silent about it.
// Gate fix wave (M-8) — unexported: nothing outside this module reads it
// (fixOverlayConfirmText, right below, is the only consumer, and no test
// imports it directly) — kept as the module-private constant it always
// should have been, rather than a public export with no external reader.
const FIX_CONFIRM_PASSWORD_SENTENCE =
  'This replaces the existing URL, which contained the WebSocket password. The saved one is password-free.';

/**
 * Names EXACTLY what the Fix action will change, shown BEFORE any request goes
 * out (Ruling A item 3). T2: including the address Fix writes, built from the
 * same `overlaySourceUrlFor(port)` the write uses, so an operator fixing an
 * old copy sees where the overlay will point from now on.
 */
export function fixOverlayConfirmText(scan: OverlayScan, port: number): string {
  if (scan.status !== 'in-scene') return '';
  const base = `This will set '${scan.inputName}' to ${scan.baseWidth}×${scan.baseHeight}, point it at ${overlaySourceUrlFor(port)} and reload it on air.`;
  return scan.currentUrl.includes('pw=') ? `${base} ${FIX_CONFIRM_PASSWORD_SENTENCE}` : base;
}

/**
 * Performs ONE of the three explicitly-chosen actions — never "create or
 * blindly update". Always re-scans first (the operator's intent was formed
 * against a scan that may be seconds old, and OBS is a live system), and
 * refuses with `ADD_OVERLAY_STALE_TEXT` if the world no longer matches that
 * intent rather than silently doing something else. Coalesced (see
 * `addOverlayInFlight` above) — safe to call from both entry points without
 * risking a duplicate Browser Source.
 */
export function runAddOverlay(client: ObsWsClient, intent: OverlayIntent, port: number): Promise<AddOverlayResult> {
  if (addOverlayInFlight !== null) return addOverlayInFlight;
  const run = performOverlayAction(client, intent, port).finally(() => {
    addOverlayInFlight = null;
    setAddOverlayBusy(false);
  });
  // Assigned BEFORE notifying busy=true: a subscriber's callback (see
  // onAddOverlayBusyChange) runs SYNCHRONOUSLY inside setAddOverlayBusy() and
  // immediately calls back into isAddOverlayBusy(), which reads this exact
  // variable — notifying first would have every listener observe the OLD
  // (still-null) value and conclude nothing is busy at all.
  addOverlayInFlight = run;
  setAddOverlayBusy(true);
  return run;
}

async function performOverlayAction(client: ObsWsClient, intent: OverlayIntent, port: number): Promise<AddOverlayResult> {
  try {
    const scan = await performOverlayScan(client);
    publishScan(client, scan);
    if (scan.status === 'unknown') return { ok: false, message: scan.message };

    // Ruling B: NO credentials in what gets written into the scene
    // collection. The password-bearing URL remains available from
    // Diagnostics' Copy button for operators who want the websocket path.
    const settings = {
      is_local_file: false,
      url: overlaySourceUrlFor(port),
      width: scan.baseWidth,
      height: scan.baseHeight,
      shutdown: false,
      restart_when_active: false,
    };

    if (intent === 'fix') {
      if (scan.status !== 'in-scene') return { ok: false, message: ADD_OVERLAY_STALE_TEXT };
      await client.request('SetInputSettings', { inputName: scan.inputName, inputSettings: settings });
      // Task 3.4 — a full re-scan (rather than hand-building the new
      // in-scene record) is the only way to get accurate settingsIssues
      // (now genuinely all-clear) and allMatches after the write; eyeEnabled
      // is unaffected by this action but a stale value would still be wrong
      // the moment the eye toggle itself changes.
      publishScan(client, await performOverlayScan(client));
      return { ok: true, action: 'updated', sceneName: scan.sceneName, inputName: scan.inputName };
    }

    if (intent === 'attach') {
      if (scan.status !== 'other-scene') return { ok: false, message: ADD_OVERLAY_STALE_TEXT };
      // Adds the EXISTING source to this scene. Deliberately no
      // SetInputSettings: the other scene's copy is the same source, so
      // touching its settings here would reconfigure a scene the operator did
      // not ask about. Fix is a separate, explicitly-confirmed action.
      await client.request('CreateSceneItem', { sceneName: scan.sceneName, sourceName: scan.inputName });
      publishScan(client, await performOverlayScan(client));
      return { ok: true, action: 'attached', sceneName: scan.sceneName, inputName: scan.inputName };
    }

    if (scan.status !== 'none') return { ok: false, message: ADD_OVERLAY_STALE_TEXT };
    let candidate = ADD_OVERLAY_BASE_NAME;
    for (let attempt = 1; attempt <= MAX_NAME_SUFFIX_ATTEMPTS; attempt++) {
      try {
        await client.request('CreateInput', {
          sceneName: scan.sceneName,
          inputName: candidate,
          inputKind: BROWSER_SOURCE_KIND,
          inputSettings: settings,
        });
        publishScan(client, await performOverlayScan(client));
        return { ok: true, action: 'created', sceneName: scan.sceneName, inputName: candidate };
      } catch (err) {
        if (!isNameTakenError(err)) throw err;
        candidate = `${ADD_OVERLAY_BASE_NAME} ${attempt + 1}`;
      }
    }
    return { ok: false, message: `Could not find a free name after ${MAX_NAME_SUFFIX_ATTEMPTS} attempts` };
  } catch (err) {
    return { ok: false, message: errorText(err) };
  }
}

// Derives overlay.html's absolute URL from the DOCK's own location: both are
// sibling singlefile bundles written into the same vite `dist/` (see
// vite.config.ts's shared outDir) whether the dock is opened via `file://`
// (OBS's real Custom Browser Dock mechanism) or `http(s)://` (a local dev
// server). Built with the WHATWG URL API rather than string concatenation so
// spaces (and any other reserved characters) already present in the dock's
// OWN path — e.g. a project directory containing a space — come out
// correctly percent-encoded in the result, and so the query string's `pw`
// value is safely encoded regardless of what characters the operator's
// password contains.
export function overlayUrlFor(port: number, password: string): string {
  const params = new URLSearchParams();
  params.set('port', String(port));
  params.set('pw', password);
  return `${overlayBaseUrl()}?${params.toString()}`;
}

function overlayBaseUrl(): string {
  const overlayUrl = new URL('overlay.html', location.href);
  overlayUrl.search = '';
  overlayUrl.hash = '';
  return overlayUrl.toString();
}

/**
 * Ruling B — the URL `add-overlay` WRITES into the scene collection. Carries
 * no credentials at all: OBS persists a Browser Source's settings verbatim in
 * the scene-collection JSON (and in any collection the operator exports or
 * shares), so `overlayUrlFor`'s `?pw=` must never end up in one just because
 * a button was clicked. Task 2.13's direct transport means the overlay counts
 * and renders perfectly with no websocket at all (src/overlay/main.ts treats
 * absent params as the fully-supported local path), so nothing is lost. A
 * NON-default port is still worth carrying: it is not a secret, and it keeps
 * the websocket path available for a custom-port setup.
 */
export function overlaySourceUrlFor(port: number): string {
  if (port === DEFAULT_WS_PORT) return overlayBaseUrl();
  const params = new URLSearchParams();
  params.set('port', String(port));
  return `${overlayBaseUrl()}?${params.toString()}`;
}

function wsRowState(client: ObsWsClient): { state: RowState; text: string } {
  switch (client.state) {
    case 'identified':
      return { state: 'ok', text: WS_CONNECTED_TEXT };
    case 'auth-failed':
      return { state: 'fail', text: WS_WRONG_PASSWORD_TEXT };
    case 'connecting':
    case 'closed':
    default:
      return { state: 'fail', text: WS_UNREACHABLE_TEXT };
  }
}

function overlayRowState(lastSeenAt: number, silenceMs: number): { state: RowState; text: string } {
  return Date.now() - lastSeenAt < silenceMs
    ? { state: 'ok', text: OVERLAY_SEEN_TEXT }
    : { state: 'warn', text: OVERLAY_NOT_SEEN_TEXT };
}

// Task 3.1 — the three locked hotkeys-row states (brief): never seen this
// boot -> neutral (nothing verified yet, not a failure — distinct from
// `overlayRowState`'s two-state ok/warn, which always has a real elapsed time
// to compare against); seen <= staleMs ago -> ok; seen > staleMs ago -> warn.
// Checked first: not connected -> warn, since no hotkey can arrive at all
// until the websocket is up, whatever the bridge's own history.
function hotkeysRowState(
  wsState: ObsWsClient['state'],
  seenAt: number | null,
  staleMs: number,
): { state: RowState; text: string } {
  if (wsState !== 'identified') return { state: 'warn', text: HOTKEYS_NEEDS_WS_TEXT };
  if (seenAt === null) return { state: 'neutral', text: HOTKEYS_NEVER_SEEN_TEXT };
  return Date.now() - seenAt <= staleMs
    ? { state: 'ok', text: HOTKEYS_OK_TEXT }
    : { state: 'warn', text: HOTKEYS_WARN_TEXT };
}

// Task 2.13 — reflects Bus.activeTransports(). 'direct only' is 'ok' (not a
// warning): it's the headline scenario this task exists for — counting,
// presets, and the overlay are all fully functional with zero OBS setup.
// 'OBS only' is 'warn' rather than 'ok': functionally identical to how this
// app behaved before this task landed, but it DOES mean the new direct
// transport isn't working on this CEF/browser, which is worth flagging (the
// controller clarification's CEF-127-confirmation concern) even though
// nothing is actually broken for the operator.
export function transportRowState(active: { local: boolean; obsws: boolean }): { state: RowState; text: string } {
  if (active.local && active.obsws) return { state: 'ok', text: `${TRANSPORT_LABEL}: direct + OBS. ${TRANSPORT_HELP_TEXT}` };
  if (active.local) return { state: 'ok', text: `${TRANSPORT_LABEL}: direct only. ${TRANSPORT_HELP_TEXT}` };
  if (active.obsws) return { state: 'warn', text: `${TRANSPORT_LABEL}: OBS only. ${TRANSPORT_HELP_TEXT}` };
  return { state: 'fail', text: `${TRANSPORT_LABEL}: not connected. ${TRANSPORT_HELP_TEXT}` };
}

// A real write+remove against the SAME localStorage the rest of the app
// depends on (DockStorage itself guards every write internally — see
// persistence.ts's safeSet/safeRemove — so this probe intentionally goes
// straight at `window.localStorage`, independent of DockStorage, to prove
// the underlying store itself is usable right now).
function probeStorage(): { state: RowState; text: string } {
  try {
    window.localStorage.setItem(PROBE_KEY, '1');
    window.localStorage.removeItem(PROBE_KEY);
    return { state: 'ok', text: STORAGE_OK_TEXT };
  } catch {
    return { state: 'fail', text: STORAGE_FAIL_TEXT };
  }
}

interface RowHandle {
  row: HTMLElement;
  textEl: HTMLElement;
}

function buildRow(testid: string, label: string): RowHandle {
  const row = el('div', { 'data-testid': testid, 'data-state': 'warn', class: 'diag-row' });
  row.appendChild(el('span', { class: 'diag-row-label' }, label));
  const textEl = el('span', { class: 'diag-row-text' });
  row.appendChild(textEl);
  return { row, textEl };
}

function setRow(handle: RowHandle, state: RowState, text: string): void {
  handle.row.dataset.state = state;
  handle.textEl.textContent = text;
}

export function mountDiagnosticsView(container: HTMLElement, opts: MountDiagnosticsViewOptions): DiagnosticsViewHandle {
  const silenceMs = opts.overlaySilenceMs ?? DEFAULT_OVERLAY_SILENCE_MS;
  const refreshMs = opts.refreshMs ?? DEFAULT_REFRESH_MS;
  const hotkeyStaleMs = opts.hotkeyStaleMs ?? DEFAULT_HOTKEY_STALE_MS;

  // Initialized "now" rather than 0 — same reasoning as live.ts's own
  // `lastOverlaySeenAt`: a freshly-mounted panel must not immediately claim
  // overlay silence before it has had any chance to hear from it at all.
  let lastOverlaySeenAt = Date.now();

  // Live mirrors of the settings form's own <input> values (kept in sync via
  // their 'input' listeners below) — used to recompute the overlay URL
  // preview as the operator types, without needing to re-read the DOM.
  let settingsPortRaw = String(opts.initialSettings.wsPort);
  let settingsPassword = opts.initialSettings.wsPassword;

  let copyConfirmTimer: ReturnType<typeof setTimeout> | null = null;

  const root = el('div', { 'data-testid': 'diagnostics-root', class: 'diagnostics-root' });
  container.appendChild(root);

  // --- Connection checklist -------------------------------------------------
  root.appendChild(el('div', { class: 'diag-section-title' }, 'Connection checklist'));
  const rowStorage = buildRow('diag-row-storage', 'Storage');
  const rowWs = buildRow('diag-row-ws', 'OBS WebSocket');
  const rowTransport = buildRow('diag-row-transport', 'Transport');
  const rowOverlay = buildRow('diag-row-overlay', 'Overlay');
  const rowHotkeys = buildRow('diag-row-hotkeys', 'Hotkeys');
  const checklist = el('div', { 'data-testid': 'diagnostics-checklist', class: 'diag-checklist' });
  checklist.append(rowStorage.row, rowWs.row, rowTransport.row, rowOverlay.row, rowHotkeys.row);
  root.appendChild(checklist);

  // --- Settings (moved here from Task 2.5's always-visible minimal row) ----
  root.appendChild(el('div', { class: 'diag-section-title' }, 'Settings'));
  const settingsRow = el('div', { class: 'settings-row' });
  const portLabel = el('label', {});
  portLabel.append('Port ');
  const portInput = el('input', {
    'data-testid': 'settings-port',
    type: 'number',
    min: '1',
    max: '65535',
  }) as HTMLInputElement;
  portInput.value = settingsPortRaw;
  portLabel.appendChild(portInput);
  settingsRow.appendChild(portLabel);

  const passwordLabel = el('label', {});
  passwordLabel.append('Password ');
  const passwordInput = el('input', { 'data-testid': 'settings-password', type: 'password' }) as HTMLInputElement;
  passwordInput.value = settingsPassword;
  passwordLabel.appendChild(passwordInput);
  settingsRow.appendChild(passwordLabel);

  // Task 2.10, item 4 — sits right next to the password field it fills.
  const passwordPasteBtn = button('settings-paste', 'Paste');
  settingsRow.appendChild(passwordPasteBtn);

  const saveBtn = button('settings-save', 'Save');
  settingsRow.appendChild(saveBtn);
  root.appendChild(settingsRow);

  const settingsError = el('div', { 'data-testid': 'diag-settings-error', class: 'field-error' });
  settingsError.hidden = true;
  root.appendChild(settingsError);

  const settingsPasteError = el('div', { 'data-testid': 'settings-paste-error', class: 'field-error' });
  settingsPasteError.hidden = true;
  root.appendChild(settingsPasteError);

  portInput.addEventListener('input', () => {
    settingsPortRaw = portInput.value;
    updateOverlayUrl();
  });
  passwordInput.addEventListener('input', () => {
    settingsPassword = passwordInput.value;
    // Review fix: the operator typing here IS them acting on a stale
    // "Paste is blocked" hint — it must disappear immediately, not linger
    // until they happen to click Paste again (which may never happen once
    // they've already typed the value in by hand).
    settingsPasteError.hidden = true;
    updateOverlayUrl();
  });
  saveBtn.addEventListener('click', () => {
    // Review fix: Save is the other moment a stale paste-error hint must
    // clear — previously it only reset on a subsequent Paste click, so an
    // invalid-port Save kept showing "Paste is blocked" right next to the
    // unrelated port error, and a successful save only LOOKED clean because
    // boot()'s reconnect happens to remount this whole view as a side
    // effect (masking the same bug on the happy path).
    settingsPasteError.hidden = true;
    const port = parsePort(portInput.value);
    if (port === null) {
      settingsError.hidden = false;
      settingsError.textContent = 'Enter a port between 1 and 65535.';
      return;
    }
    settingsError.hidden = true;
    // Task 3.0 (carry-forward fix wave) — a reset in flight refuses the
    // save (main.ts's `resetInFlight` guard) and hands back a note instead
    // of persisting/reconnecting; reuses this SAME box the port-validation
    // error above already uses rather than a second inline-error element.
    const refusal = opts.onSaveSettings(port, passwordInput.value);
    if (refusal !== null) {
      settingsError.hidden = false;
      settingsError.textContent = refusal;
    }
  });

  // OBS's Custom Browser Dock never delivers Cmd/Ctrl+V to page content, so
  // this is the operator's only way to get a copied password into the field
  // at all. On rejection (permission denied/unavailable), a read that never
  // settles (B2: OBS's own dock, cut off by clipboard-keys.ts's
  // readClipboardText() timeout) or an empty read, the field is left
  // completely untouched and an inline hint takes over — never a silent
  // no-op an operator could mistake for "it worked."
  passwordPasteBtn.addEventListener('click', () => {
    settingsPasteError.hidden = true;
    void pasteIntoField(passwordInput, {
      onBlocked: () => {
        settingsPasteError.hidden = false;
        settingsPasteError.textContent = CLIPBOARD_BLOCKED_TEXT;
      },
      // pasteIntoField() dispatches the 'input' event itself (not called
      // directly) so the existing 'input' listener above — and any future
      // one — updates state exactly as if the operator had typed it, with
      // no separate code path to keep in sync.
      onFilled: () => {
        settingsPasteError.hidden = true;
      },
    });
  });

  // --- Version ---------------------------------------------------------
  root.appendChild(el('div', { 'data-testid': 'diag-version' }, `Version ${VERSION}`));

  // --- URL generators --------------------------------------------------
  // Ruling B: the two overlay URLs are DIFFERENT and must be labelled as
  // such. This one is the MANUAL path — it carries `?pw=` so an operator who
  // wants the websocket transport (richer status once Phase 3 lands LIVE
  // detection) can paste it into a Browser Source themselves, accepting that
  // OBS will persist the password in the scene collection. The `add-overlay`
  // button below deliberately writes the OTHER, password-free URL.
  root.appendChild(
    el('div', { class: 'diag-section-title' }, 'Overlay URL for a Browser Source you add by hand (includes your password)'),
  );
  const overlayUrlRow = el('div', { class: 'diag-url-row' });
  const overlayUrlInput = el('input', { 'data-testid': 'diag-overlay-url', type: 'text', readonly: 'readonly' }) as HTMLInputElement;
  overlayUrlRow.appendChild(overlayUrlInput);
  const copyOverlayUrlBtn = button('diag-copy-overlay-url', 'Copy overlay URL (with password)');
  overlayUrlRow.appendChild(copyOverlayUrlBtn);
  root.appendChild(overlayUrlRow);

  // --- Task 2.12 + gate fix wave (Ruling A): add overlay to scene ---------
  // The operator-feedback-driven shortcut ("that's a lot of steps ... going
  // to diagnostics etc"): once connected, skip manually adding + configuring
  // a Browser Source entirely.
  //
  // The button is now SCAN-DRIVEN (Ruling A): a scene-aware detection pass
  // runs at mount and on every identify, and the label/behaviour come from
  // its verdict BEFORE the first click — "Add overlay to my scene" only when
  // nothing exists anywhere, "Fix overlay settings" (with an explicit
  // confirmation naming what changes) when one is already in THIS scene, and
  // "Add overlay to this scene" when one exists only in another scene. Busy
  // state remains a SHARED lock (`isAddOverlayBusy`/`onAddOverlayBusyChange`,
  // module scope) so a click on the Live tab's mirror disables THIS button
  // too, and vice versa.
  root.appendChild(el('div', { class: 'diag-section-title' }, 'Add the overlay for me'));
  const addOverlayBtn = button('add-overlay', ADD_OVERLAY_CHECKING_LABEL);
  root.appendChild(addOverlayBtn);
  const addOverlayNote = el('div', { 'data-testid': 'add-overlay-note', class: 'diag-note' });
  addOverlayNote.hidden = true;
  root.appendChild(addOverlayNote);
  // T2: its own slot, like the three below, because it can be true with
  // any of them, and it must never be folded into the "Overlay not rendering"
  // banner or the scan-failed error, which mean different things.
  const addOverlayOldCopy = el('div', { 'data-testid': 'add-overlay-old-copy', class: 'diag-note diag-note-warn' }, OVERLAY_OLD_COPY_TEXT);
  addOverlayOldCopy.hidden = true;
  root.appendChild(addOverlayOldCopy);
  // Task 3.4 (AC 29/30) — three more note slots, each with its own stable
  // testid, alongside the existing single-string `add-overlay-note` above
  // (which stays reserved for the `attach` case's "already exists in X"
  // text): a settings-mismatch list, the eye-off note, and the multi-source
  // warning can all be true AT THE SAME TIME as each other (and independently
  // of `note`), so folding them into one string would either lose one or
  // force fragile substring assertions in tests.
  const addOverlaySettingsIssues = el('div', { 'data-testid': 'add-overlay-settings-issues', class: 'diag-note diag-note-warn' });
  addOverlaySettingsIssues.hidden = true;
  root.appendChild(addOverlaySettingsIssues);
  const addOverlayEyeOff = el('div', { 'data-testid': 'add-overlay-eye-off', class: 'diag-note diag-note-warn' }, OVERLAY_EYE_OFF_TEXT);
  addOverlayEyeOff.hidden = true;
  root.appendChild(addOverlayEyeOff);
  const addOverlayMultiSource = el('div', { 'data-testid': 'add-overlay-multi-source', class: 'diag-note diag-note-warn' });
  addOverlayMultiSource.hidden = true;
  root.appendChild(addOverlayMultiSource);
  root.appendChild(el('div', { 'data-testid': 'add-overlay-url-note', class: 'diag-note' }, ADD_OVERLAY_URL_NOTE));
  const addOverlayRetryBtn = button('add-overlay-retry', 'Check again');
  addOverlayRetryBtn.hidden = true;
  root.appendChild(addOverlayRetryBtn);
  // The Fix path's blocking confirmation (Ruling A item 3): built once and
  // toggled, same as every other node in this view.
  const fixConfirmBox = el('div', { 'data-testid': 'add-overlay-fix-confirm', class: 'confirm-box' });
  const fixConfirmText = el('span', { 'data-testid': 'add-overlay-fix-text' });
  const fixApplyBtn = button('add-overlay-fix-apply', 'Apply');
  const fixCancelBtn = button('add-overlay-fix-cancel', 'Cancel');
  fixConfirmBox.append(fixConfirmText, fixApplyBtn, fixCancelBtn);
  fixConfirmBox.hidden = true;
  root.appendChild(fixConfirmBox);
  const addOverlayConfirm = el('div', { 'data-testid': 'add-overlay-confirm', class: 'copy-confirm' });
  addOverlayConfirm.hidden = true;
  root.appendChild(addOverlayConfirm);
  const addOverlayError = el('div', { 'data-testid': 'add-overlay-error', class: 'field-error' });
  addOverlayError.hidden = true;
  root.appendChild(addOverlayError);

  /** The port the URL PREVIEW above is showing right now — add-overlay must write from the same source of truth (review fold-in: the preview tracked keystrokes while the write used the mount-time value). */
  function currentPort(): number {
    return parsePort(settingsPortRaw) ?? opts.initialSettings.wsPort;
  }

  // Whether `add-overlay-error` is currently showing the SCAN's own
  // inconclusive message (as opposed to an action's error) — so a later,
  // successful scan clears it without also wiping an action error the
  // operator still needs to read.
  let scanErrorShown = false;

  function updateAddOverlayUi(): void {
    const state = addOverlayButtonState(opts.client);
    addOverlayBtn.textContent = state.label;
    addOverlayBtn.disabled = state.disabled;
    addOverlayNote.hidden = state.note === null;
    addOverlayNote.textContent = state.note ?? '';
    addOverlayOldCopy.hidden = !state.oldCopy;
    // Task 3.4 (AC 29/30) — same shared-state derivation the button label
    // itself comes from, so this note can never disagree with what the
    // button is about to do.
    addOverlaySettingsIssues.hidden = state.settingsIssues.length === 0;
    addOverlaySettingsIssues.textContent = state.settingsIssues.join('; ');
    addOverlayEyeOff.hidden = !state.eyeOff;
    addOverlayMultiSource.hidden = state.multiSourceWarning === null;
    addOverlayMultiSource.textContent = state.multiSourceWarning ?? '';
    addOverlayRetryBtn.hidden = !state.retry;
    if (state.retryMessage !== null) {
      addOverlayError.hidden = false;
      addOverlayError.textContent = state.retryMessage;
      scanErrorShown = true;
    } else if (scanErrorShown) {
      addOverlayError.hidden = true;
      scanErrorShown = false;
    }
    // A confirmation that is no longer about the current verdict (the scene
    // changed under it, or the scan re-ran) must not linger with an Apply
    // button that would now do something else.
    if (state.intent !== 'fix') fixConfirmBox.hidden = true;
  }

  const unsubAddOverlayBusy = onAddOverlayBusyChange(() => updateAddOverlayUi());
  const unsubOverlayScan = onOverlayScanChange(() => updateAddOverlayUi());
  // Ruling A item 1: seed the verdict at mount and on every (re)identify, so
  // the label is truthful before the operator's first click rather than after
  // their first mutation.
  const unsubScanOnIdentify = opts.client.on('identified', () => {
    void refreshOverlayScan(opts.client);
  });

  function applyAddOverlayResult(result: AddOverlayResult): void {
    updateAddOverlayUi();
    if (result.ok) {
      addOverlayConfirm.hidden = false;
      addOverlayConfirm.textContent =
        result.action === 'updated' ? 'Overlay settings updated' : `Overlay added to ${result.sceneName}`;
    } else {
      addOverlayError.hidden = false;
      addOverlayError.textContent = result.message;
      scanErrorShown = false;
    }
  }

  function startAddOverlay(intent: OverlayIntent): void {
    addOverlayConfirm.hidden = true;
    addOverlayError.hidden = true;
    fixConfirmBox.hidden = true;
    // runAddOverlay() flips the shared busy lock SYNCHRONOUSLY before it
    // returns (see setAddOverlayBusy in the module-level implementation
    // above), which fires the onAddOverlayBusyChange subscription above — so
    // this button (and the Live tab's mirror, if mounted) is already showing
    // disabled by the time this line finishes.
    void runAddOverlay(opts.client, intent, currentPort()).then(applyAddOverlayResult);
  }

  addOverlayBtn.addEventListener('click', () => {
    const state = addOverlayButtonState(opts.client);
    if (state.intent === null) return;
    if (state.intent === 'fix') {
      // Ruling A item 3: the ONLY mutating path that reconfigures a source
      // the operator already owns names exactly what it will change first,
      // and issues nothing until Apply.
      const scan = getOverlayScan(opts.client);
      addOverlayConfirm.hidden = true;
      addOverlayError.hidden = true;
      fixConfirmText.textContent = scan ? fixOverlayConfirmText(scan, currentPort()) : '';
      fixConfirmBox.hidden = false;
      return;
    }
    startAddOverlay(state.intent);
  });
  fixApplyBtn.addEventListener('click', () => startAddOverlay('fix'));
  fixCancelBtn.addEventListener('click', () => {
    fixConfirmBox.hidden = true;
  });
  addOverlayRetryBtn.addEventListener('click', () => {
    addOverlayError.hidden = true;
    void refreshOverlayScan(opts.client);
  });

  root.appendChild(el('div', { class: 'diag-section-title' }, 'Dock URL (for re-adding)'));
  const dockUrlRow = el('div', { class: 'diag-url-row' });
  const dockUrlInput = el('input', { 'data-testid': 'diag-dock-url', type: 'text', readonly: 'readonly' }) as HTMLInputElement;
  dockUrlInput.value = location.href;
  dockUrlRow.appendChild(dockUrlInput);
  const copyDockUrlBtn = button('diag-copy-dock-url', 'Copy dock URL');
  dockUrlRow.appendChild(copyDockUrlBtn);
  root.appendChild(dockUrlRow);

  const copyConfirm = el('span', { 'data-testid': 'copy-confirm', class: 'copy-confirm' }, 'Copied!');
  copyConfirm.hidden = true;
  root.appendChild(copyConfirm);
  // Review fold-in (L4 / AC 23): a DENIED clipboard write used to produce no
  // visible change whatsoever — the "no false success" half of AC 23 held,
  // but the "surfaces the select-to-copy fallback" half did not. In an OBS
  // CEF dock (the exact environment these buttons exist for) that left the
  // operator clicking Copy with zero feedback on the manual setup path.
  const copyFallback = el('div', { 'data-testid': 'copy-fallback', class: 'field-error' }, COPY_BLOCKED_TEXT);
  copyFallback.hidden = true;
  root.appendChild(copyFallback);

  function showCopyConfirm(): void {
    copyFallback.hidden = true;
    copyConfirm.hidden = false;
    if (copyConfirmTimer !== null) clearTimeout(copyConfirmTimer);
    copyConfirmTimer = setTimeout(() => {
      copyConfirm.hidden = true;
      copyConfirmTimer = null;
    }, COPY_CONFIRM_MS);
  }

  /** Selects the source element's text so the operator's own Cmd/Ctrl+C still works after a denied programmatic write. */
  function selectFallbackSource(source: HTMLInputElement | HTMLElement): void {
    try {
      if (source instanceof HTMLInputElement) {
        source.focus();
        source.select();
        return;
      }
      const range = document.createRange();
      range.selectNodeContents(source);
      const sel = document.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    } catch {
      // Selection is a nicety on top of the visible hint — never let it be
      // the reason the hint itself fails to appear.
    }
  }

  async function copyText(text: string, fallbackSource: HTMLInputElement | HTMLElement): Promise<void> {
    copyFallback.hidden = true;
    try {
      await navigator.clipboard.writeText(text);
      showCopyConfirm();
    } catch {
      copyConfirm.hidden = true; // never a false "Copied!"
      copyFallback.hidden = false;
      selectFallbackSource(fallbackSource);
    }
  }

  copyOverlayUrlBtn.addEventListener('click', () => {
    void copyText(overlayUrlInput.value, overlayUrlInput);
  });
  copyDockUrlBtn.addEventListener('click', () => {
    void copyText(dockUrlInput.value, dockUrlInput);
  });

  function updateOverlayUrl(): void {
    const port = parsePort(settingsPortRaw);
    if (port === null) return; // keep the last valid preview displayed
    overlayUrlInput.value = overlayUrlFor(port, settingsPassword);
  }

  // --- Event log -------------------------------------------------------
  root.appendChild(el('div', { class: 'diag-section-title' }, 'Event log'));
  const logEl = el('div', { 'data-testid': 'diag-log', class: 'diag-log' });
  root.appendChild(logEl);
  const copyLogBtn = button('diag-copy-log', 'Copy diagnostics');
  root.appendChild(copyLogBtn);

  // Review fix (Minor 5): a text selection the operator made inside the log
  // (to copy a specific line, say) must survive the next poll tick instead
  // of being silently destroyed by a `textContent = ''` rebuild mid-
  // selection. `document.getSelection()`'s anchor node is the one reliable
  // signal available without tracking selection state ourselves — if it
  // sits inside `logEl`, skip the rebuild entirely this tick; the next
  // tick (or the next explicit refresh(), e.g. after the selection is
  // cleared) picks up whatever changed in the meantime.
  function selectionIntersectsLog(): boolean {
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0) return false;
    const anchorNode = sel.anchorNode;
    return anchorNode !== null && logEl.contains(anchorNode);
  }

  function updateLog(): void {
    if (selectionIntersectsLog()) return;
    const lines = opts.storage.readLog().slice(-LOG_TAIL).reverse(); // newest-first
    logEl.textContent = '';
    for (const line of lines) {
      logEl.appendChild(el('div', { class: 'diag-log-line' }, line));
    }
  }

  function buildDiagnosticsText(): string {
    const rows: Array<[string, RowHandle]> = [
      ['Storage', rowStorage],
      ['OBS WebSocket', rowWs],
      ['Transport', rowTransport],
      ['Overlay', rowOverlay],
      // Task 3.1 — now a real, checked row: mirrors its actual state like
      // every other line instead of a fixed "not built yet" placeholder.
      ['Hotkeys', rowHotkeys],
    ];
    const checklistText = rows.map(([label, r]) => `${label}: ${r.row.dataset.state}. ${r.textEl.textContent}`).join('\n');
    // Task 3.4 (AC 29/30) — the same shared add-overlay state the visible
    // notes above render from, folded into the copyable dump so a remote
    // helper reading a pasted report sees the exact same mismatches/warnings
    // the operator sees on screen.
    const addOverlayState = addOverlayButtonState(opts.client);
    const overlayDiagLines: string[] = [];
    if (addOverlayState.oldCopy) overlayDiagLines.push(OVERLAY_OLD_COPY_TEXT);
    if (addOverlayState.settingsIssues.length > 0) {
      overlayDiagLines.push(`Overlay settings issues: ${addOverlayState.settingsIssues.join('; ')}`);
    }
    if (addOverlayState.eyeOff) overlayDiagLines.push(OVERLAY_EYE_OFF_TEXT);
    if (addOverlayState.multiSourceWarning !== null) overlayDiagLines.push(addOverlayState.multiSourceWarning);
    const lines = opts.storage.readLog().slice(-LOG_TAIL).reverse();
    return [
      `Live Counter diagnostics, v${VERSION}`,
      '',
      checklistText,
      // T2: whether the port and password came from the installer's
      // connection file or were typed here. Never the password itself.
      connectionSourceLine(opts.storage.loadSettings()),
      ...(overlayDiagLines.length > 0 ? ['', ...overlayDiagLines] : []),
      '',
      '--- Event log (most recent first, up to 100 lines) ---',
      ...lines,
    ].join('\n');
  }

  copyLogBtn.addEventListener('click', () => {
    // The log element itself is the manual fallback here — it holds the same
    // lines the copied text does, and it is already selectable.
    void copyText(buildDiagnosticsText(), logEl);
  });

  // --- Task 2.14: Reset everything (PRD §9, AC 26) -----------------------
  root.appendChild(el('div', { class: 'diag-section-title' }, 'Reset'));
  const resetAllBtn = button('diag-reset-all', 'Reset everything');
  root.appendChild(resetAllBtn);

  const resetAllConfirmBox = el('div', { 'data-testid': 'diag-reset-all-confirm', class: 'confirm-box' });
  resetAllConfirmBox.appendChild(el('span', {}, RESET_ALL_WARNING_TEXT));
  // T8 part 4: on air, the confirm also says what viewers will see.
  const resetAllOnAir = el('div', { 'data-testid': 'reset-all-on-air', class: 'sheet-warn' });
  resetAllOnAir.hidden = true;
  resetAllConfirmBox.appendChild(resetAllOnAir);
  const resetAllConfirmBtn = button('reset-all-confirm', 'Yes, reset everything');
  const resetAllCancelBtn = button('reset-all-cancel', 'Cancel');
  resetAllConfirmBox.append(resetAllConfirmBtn, resetAllCancelBtn);
  resetAllConfirmBox.hidden = true;
  root.appendChild(resetAllConfirmBox);

  // Shown once, right after a reset-all reboot lands back on this same
  // Diagnostics pane (main.ts's boot() never touches tab activation) — a
  // plain in-memory flag passed through THIS mount's own options, not
  // anything persisted, since the whole point is that storage was just
  // wiped.
  const resetAllDone = el('div', { 'data-testid': 'diag-reset-done', class: 'copy-confirm' }, RESET_ALL_DONE_TEXT);
  resetAllDone.hidden = !(opts.justReset ?? false);
  root.appendChild(resetAllDone);

  resetAllBtn.addEventListener('click', () => {
    const onAir = opts.onAir?.onAir() ?? false;
    resetAllOnAir.hidden = !onAir;
    resetAllOnAir.textContent = onAir && opts.onAir ? opts.onAir.line('Viewers will see the counter leave the screen.') : '';
    resetAllConfirmBox.hidden = false;
  });
  resetAllCancelBtn.addEventListener('click', () => {
    resetAllConfirmBox.hidden = true;
  });
  resetAllConfirmBtn.addEventListener('click', () => {
    resetAllConfirmBox.hidden = true;
    // The entire sequence — dispose the OLD controller/timer/heartbeat
    // FIRST, clear local storage, await the persistent-data mirror clear,
    // THEN re-boot — is owned by main.ts's `onResetAll` (fix wave, Important
    // 1): only main.ts holds the references needed to stop the old stack
    // before anything touches storage. See that callback's own doc comment
    // for why the ordering matters (an automatic session's still-running
    // timer would otherwise write a fresh session back mid-clear).
    void opts.onResetAll().catch((err) => {
      // Defense in depth only — onResetAll is designed to never reject
      // (every step it owns already catches/reports its own failures), but
      // a click handler must never produce an unhandled rejection regardless.
      // eslint-disable-next-line no-console
      console.error('[dock] reset-all failed', err);
    });
  });

  // --- Refresh wiring ----------------------------------------------------
  function updateChecklist(): void {
    const storageResult = probeStorage();
    setRow(rowStorage, storageResult.state, storageResult.text);

    const wsResult = wsRowState(opts.client);
    setRow(rowWs, wsResult.state, wsResult.text);

    const transportResult = transportRowState(opts.bus.activeTransports());
    setRow(rowTransport, transportResult.state, transportResult.text);

    const overlayResult = overlayRowState(lastOverlaySeenAt, silenceMs);
    setRow(rowOverlay, overlayResult.state, overlayResult.text);

    const hotkeysResult = hotkeysRowState(opts.client.state, opts.bridgeSeenAt(), hotkeyStaleMs);
    setRow(rowHotkeys, hotkeysResult.state, hotkeysResult.text);

    updateAddOverlayUi();
  }

  // T8: the Status tab's dot reads this count (see onChecksChange).
  let lastReportedChecks = -1;
  function reportChecks(): void {
    const toCheck = [rowStorage, rowWs, rowTransport, rowOverlay, rowHotkeys].filter(
      (r) => r.row.dataset.state === 'warn' || r.row.dataset.state === 'fail',
    ).length;
    if (toCheck === lastReportedChecks) return;
    lastReportedChecks = toCheck;
    opts.onChecksChange?.(toCheck);
  }

  function refresh(): void {
    updateChecklist();
    reportChecks();
    updateLog();
    updateOverlayUrl();
    // Ruling A item 1: a tab activation re-establishes the verdict too — the
    // program scene may well have changed since the last look, and this is
    // the moment the operator is about to read the button.
    void refreshOverlayScan(opts.client);
  }

  const unsubBus = opts.bus.onMessage((m: BusMessage) => {
    if (m.kind === 'hello' || m.kind === 'overlay-status') {
      lastOverlaySeenAt = Date.now();
    }
  });

  // Every 2s WHILE the tab is actually visible (brief: "no full-container
  // rebuild from timers") — `container` is the pane element itself, whose
  // `hidden` attribute main.ts's wireTabs() toggles on tab switch, so this
  // is a cheap, always-correct visibility check with no extra state to keep
  // in sync.
  // T8: the checklist itself is also re-read while the tab is hidden (it
  // only sets a few text nodes), so the Status tab's dot stays current from
  // Live. The log still waits for the tab.
  const pollHandle = setInterval(() => {
    updateChecklist();
    reportChecks();
    if (container.hidden) return;
    updateLog();
  }, refreshMs);

  refresh();

  return {
    refresh,
    destroy(): void {
      unsubBus();
      unsubAddOverlayBusy();
      unsubOverlayScan();
      unsubScanOnIdentify();
      clearInterval(pollHandle);
      if (copyConfirmTimer !== null) clearTimeout(copyConfirmTimer);
      // A settings-save reconnect tears this instance down and immediately
      // mounts a fresh one into the SAME container (main.ts's boot()) — this
      // view builds its DOM once at mount and never rebuilds it, so without
      // clearing here a second mount would append a SECOND set of every
      // testid alongside the first (duplicate diag-row-*/settings-* nodes).
      container.innerHTML = '';
    },
  };
}
