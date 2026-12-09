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
import { CLIPBOARD_BLOCKED_TEXT, pasteIntoField, setFieldCopyText } from './clipboard-keys.js';
import { el, button, parsePort, DEFAULT_WS_PORT } from './views/dom.js';
import { connectionSourceLine } from './installer-config.js';
import { CONNECTION_GRACE_MS } from './connection-grace.js';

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
  /** T8 part 6: the key bound to +1, for "Keys ready (+1 is …)". */
  keyHint?: () => string | null;
  /** T10: opens first-time setup again (the footer's "Run first-time setup again"). */
  onRunFirstRun?: () => void;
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
const WS_UNREACHABLE_TEXT =
  'Not connected to OBS. In OBS, open Tools → WebSocket Server Settings, tick Enable WebSocket server, then check the port in Connection settings.';
const WS_WRONG_PASSWORD_TEXT =
  'OBS turned down the password. In OBS, open Tools → WebSocket Server Settings → Show Connect Info, then put the password in Connection settings below.';
const OVERLAY_SEEN_TEXT = 'The overlay is connected';
const OVERLAY_NOT_SEEN_TEXT =
  'The overlay hasn’t answered. Add it to a scene below, or open the scene it’s in.';
// Task 2.13 — the direct panel<->overlay transport's own row. Always
// suffixed with the SAME help text (item 5 of the brief: "document that in
// the row's help text") regardless of which transports are currently up,
// since persistence/LIVE/add-overlay's dependency on obs-websocket doesn't
// change with the transport's own state.
// R2: plain words, ON AIR (not LIVE), and "still" when only the direct link is up.
const TRANSPORT_HELP_TEXT = 'The keys, Stream Deck, ON AIR and Add the overlay need OBS.';
export const TRANSPORT_BOTH_TEXT = 'The panel reaches the overlay directly and through OBS.';
export const TRANSPORT_LOCAL_TEXT = 'The panel still reaches the overlay.';
export const TRANSPORT_OBS_TEXT = 'The panel reaches the overlay only through OBS. Counting works, but the direct link isn’t working in this OBS.';
export const TRANSPORT_NONE_TEXT = 'The panel can’t reach the overlay. Connect to OBS, or reopen the panel.';
// Task 3.1 — the hotkey bridge's three real states, driven by
// `bridgeSeenAt()` (main.ts's `bridgeLastSeenAt` closure, updated by
// installHotkeyBridge's `onBridgeSeen` on every valid payload including the
// Lua script's own 30s `hello` heartbeat — see hotkey-bridge.ts): never seen
// this boot -> neutral (nothing to report yet, not a failure); seen recently
// -> ok; seen once but gone quiet -> warn (the script may have been removed,
// or OBS's Scripts list reloaded without it).
const HOTKEYS_NEVER_SEEN_TEXT =
  'The keys haven’t been heard from yet. If the script is missing, add counter-hotkeys.lua in Tools → Scripts. The keys come set; change them in OBS Settings → Hotkeys.';
// Hotkey presses reach the dock only as obs-websocket events (Lua script ->
// the channel input's settings -> InputSettingsChanged), so with no
// connection the install hint above would point at the wrong fix.
const HOTKEYS_NEEDS_WS_TEXT = 'The keys need the OBS connection';
export const HOTKEYS_OK_TEXT = 'Keys ready';
const HOTKEYS_WARN_TEXT = 'The keys have gone quiet. Was the script removed, or were OBS Scripts reloaded?';
const STORAGE_OK_TEXT = 'Count saved on this computer';
const STORAGE_FAIL_TEXT =
  'This computer won’t let the panel save. Settings and the count may be lost when OBS closes.';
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
export const ADD_OVERLAY_FIX_LABEL = 'Fix the overlay';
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

// T8 part 10: obs-websocket's GetInputSettings leaves out every setting
// still at its default, so a Browser Source left at OBS's own size has no
// width or height at all. Read those as the browser source's defaults
// (800 x 600, 30 fps), never as "width NaN".
const BROWSER_SOURCE_DEFAULT_WIDTH = 800;
const BROWSER_SOURCE_DEFAULT_HEIGHT = 600;
const BROWSER_SOURCE_DEFAULT_FPS = 30;

function settingNumber(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function computeSettingsIssues(settings: Record<string, unknown>, baseWidth: number, baseHeight: number): string[] {
  const issues: string[] = [];
  const width = settingNumber(settings.width, BROWSER_SOURCE_DEFAULT_WIDTH);
  if (width !== baseWidth) issues.push(`width ${width}, expected ${baseWidth}`);
  const height = settingNumber(settings.height, BROWSER_SOURCE_DEFAULT_HEIGHT);
  if (height !== baseHeight) issues.push(`height ${height}, expected ${baseHeight}`);
  if (settings.shutdown === true) issues.push(`"${SHUTDOWN_LABEL}" is on, expected off`);
  if (settings.restart_when_active === true) issues.push(`"${RESTART_LABEL}" is on, expected off`);
  if (settings.fps_custom === true) {
    const fps = settingNumber(settings.fps, BROWSER_SOURCE_DEFAULT_FPS);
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
  return `The overlay is in ${matches.length} sources: ${matches.join(', ')}. ${extra} so ON AIR shows correctly.`;
}

// T2 (improvement review INSTALL-5, T1 Q4): shown when the in-scene overlay
// source's URL is in a different folder from this dock. The installer moves
// Live Counter into obs-studio/live-counter/ but leaves Browser Sources alone
// (the scene stays the operator's choice), so an existing overlay keeps
// pointing at the old copy until the operator clicks Fix the overlay.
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
export const OVERLAY_EYE_OFF_TEXT = 'The overlay is hidden in this scene. Click the eye next to it in Sources.';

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
// T10: `targetScene` scans that scene instead of the Program scene, for
// first-time setup's "Add to <scene>". Such a scan is never published (the
// Status rows and the Live block describe the Program scene only).
async function performOverlayScan(client: ObsWsClient, targetScene?: string): Promise<OverlayScan> {
  try {
    const videoSettings = await client.request('GetVideoSettings');
    const baseWidth = Number(videoSettings.baseWidth);
    const baseHeight = Number(videoSettings.baseHeight);

    let sceneName: string;
    if (targetScene !== undefined) {
      sceneName = targetScene;
    } else {
      const sceneResp = await client.request('GetCurrentProgramScene');
      sceneName = String(sceneResp.currentProgramSceneName);
    }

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
// T9 (R2 Q2): the field under this line shows the password masked.
export const ADD_OVERLAY_BY_HAND_TEXT =
  'Adding it by hand? Copy this address into a Browser Source. The password is hidden here, but the copy includes it.';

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

/**
 * T10: first-time setup's "Add to <scene>", for any scene the operator picks
 * (not only the Program scene). The same scene-aware rule as the Status
 * button, decided by a fresh scan of that scene: no overlay anywhere creates
 * one, an overlay already in that scene is fixed (never given a second one),
 * and an overlay in another scene is added to this one as the same source.
 * Shares the single-flight lock with `runAddOverlay`.
 */
export function runAddOverlayToScene(client: ObsWsClient, sceneName: string, port: number): Promise<AddOverlayResult> {
  if (addOverlayInFlight !== null) return addOverlayInFlight;
  const run = performOverlayAction(client, 'auto', port, sceneName).finally(() => {
    addOverlayInFlight = null;
    setAddOverlayBusy(false);
  });
  addOverlayInFlight = run;
  setAddOverlayBusy(true);
  return run;
}

async function performOverlayAction(
  client: ObsWsClient,
  requested: OverlayIntent | 'auto',
  port: number,
  targetScene?: string,
): Promise<AddOverlayResult> {
  // After any write, publish the Program scene's own scan: it is the only
  // one Status and Live describe (T10: even when first-time setup acted on
  // another scene).
  const publishAfter = async (): Promise<void> => {
    publishScan(client, await performOverlayScan(client));
  };
  try {
    const scan = await performOverlayScan(client, targetScene);
    if (targetScene === undefined) publishScan(client, scan);
    if (scan.status === 'unknown') return { ok: false, message: scan.message };
    const intent: OverlayIntent =
      requested !== 'auto' ? requested : scan.status === 'in-scene' ? 'fix' : scan.status === 'other-scene' ? 'attach' : 'create';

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
      await publishAfter();
      return { ok: true, action: 'updated', sceneName: scan.sceneName, inputName: scan.inputName };
    }

    if (intent === 'attach') {
      if (scan.status !== 'other-scene') return { ok: false, message: ADD_OVERLAY_STALE_TEXT };
      // Adds the EXISTING source to this scene. Deliberately no
      // SetInputSettings: the other scene's copy is the same source, so
      // touching its settings here would reconfigure a scene the operator did
      // not ask about. Fix is a separate, explicitly-confirmed action.
      await client.request('CreateSceneItem', { sceneName: scan.sceneName, sourceName: scan.inputName });
      await publishAfter();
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
        await publishAfter();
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

/**
 * T9 (R2 Q2): what the Status tab SHOWS for the manual overlay address. The
 * password is masked so a glance, a screen share or a screenshot never
 * reveals it; Copy overlay URL still copies `overlayUrlFor`'s full address.
 * An empty password has nothing to hide, so it stays empty.
 */
export const OVERLAY_URL_PASSWORD_MASK = '******';
export function overlayUrlMaskedFor(port: number, password: string): string {
  return overlayUrlFor(port, password === '' ? '' : OVERLAY_URL_PASSWORD_MASK);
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
  keyHint: string | null = null,
): { state: RowState; text: string } {
  if (wsState !== 'identified') return { state: 'warn', text: HOTKEYS_NEEDS_WS_TEXT };
  if (seenAt === null) return { state: 'neutral', text: HOTKEYS_NEVER_SEEN_TEXT };
  return Date.now() - seenAt <= staleMs
    ? { state: 'ok', text: keyHint ? `${HOTKEYS_OK_TEXT} (+1 is ${keyHint})` : HOTKEYS_OK_TEXT }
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
  if (active.local && active.obsws) return { state: 'ok', text: TRANSPORT_BOTH_TEXT };
  if (active.local) return { state: 'ok', text: `${TRANSPORT_LOCAL_TEXT} ${TRANSPORT_HELP_TEXT}` };
  if (active.obsws) return { state: 'warn', text: TRANSPORT_OBS_TEXT };
  return { state: 'fail', text: `${TRANSPORT_NONE_TEXT} ${TRANSPORT_HELP_TEXT}` };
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
  const row = el('li', { 'data-testid': testid, 'data-state': 'warn', class: 'diag-row', 'data-check': label });
  row.appendChild(el('span', { class: 'diag-row-dot', 'aria-hidden': 'true' }));
  const textEl = el('span', { class: 'diag-row-text' });
  row.appendChild(textEl);
  return { row, textEl };
}

function setRow(handle: RowHandle, state: RowState, text: string): void {
  handle.row.dataset.state = state;
  handle.textEl.textContent = text;
}

// T8 part 6 (board "Status"): the Status tab. A summary card (all good, or
// "N things to check" with one plain line), each check as a row with its
// fix, then three folds (Add the overlay to a scene, Connection settings,
// Recent events), Copy details for a helper, the version and
// Reset everything. Built once and toggled, as before; every check, fix and
// testid the Diagnostics tab had stays.
type StatusFoldKey = 'overlay' | 'connection' | 'events';
const STATUS_FOLDS_KEY = 'lc.statusFolds.v1';

function readStatusFolds(): Set<StatusFoldKey> {
  try {
    const raw = window.localStorage.getItem(STATUS_FOLDS_KEY);
    const list: unknown = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(list)) return new Set();
    return new Set(list.filter((k): k is StatusFoldKey => k === 'overlay' || k === 'connection' || k === 'events'));
  } catch {
    return new Set();
  }
}

function saveStatusFolds(open: Set<StatusFoldKey>): void {
  try {
    window.localStorage.setItem(STATUS_FOLDS_KEY, JSON.stringify([...open]));
  } catch {
    // A full or blocked store only costs remembering the folds.
  }
}

// The one plain line under "N things to check", most serious first: a store
// that cannot save comes first because "Counting works" would not be the
// whole truth, then the OBS connection, the overlay, the keys, the link.
export const STATUS_ALL_GOOD_TITLE = 'All good';
export const STATUS_ALL_GOOD_LINE = 'Counting, the overlay and the keys are ready.';
// T8 V5 (Q11): until OBS first answers (or the grace period runs out), the
// card says this rather than flash "2 things to check" while connecting.
export const STATUS_CHECKING_TITLE = 'Checking';
export const STATUS_CHECKING_LINE = 'Waiting for OBS to answer.';
export const STATUS_CONN_NOT_CONNECTED = 'Not connected';
const STATUS_LINE_STORAGE = 'Counting works, but this computer may not keep it after OBS closes.';
const STATUS_LINE_WS = 'Counting works. Connect to OBS for the keys and ON AIR.';
const STATUS_LINE_OVERLAY = 'Counting works. Fix the overlay before you go live.';
const STATUS_LINE_KEYS = 'Counting works. The keys need a look.';
const STATUS_LINE_LINK = 'Counting works. The link to the overlay needs a look.';
export const RUN_FIRST_RUN_LABEL = 'Run first-time setup again';
export const OVERLAY_MISSING_TEXT = 'The overlay isn’t in this scene yet.';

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

  const openFolds = readStatusFolds();
  const folds = new Map<StatusFoldKey, { details: HTMLDetailsElement; value: HTMLElement }>();
  function fold(key: StatusFoldKey, title: string): { details: HTMLDetailsElement; body: HTMLElement; value: HTMLElement } {
    const details = el('details', { 'data-testid': `status-fold-${key}`, class: 'status-fold' }) as HTMLDetailsElement;
    details.open = openFolds.has(key);
    const summary = el('summary', { class: 'status-fold-summary', 'data-testid': `status-fold-${key}-summary` });
    summary.appendChild(el('span', { class: 'status-fold-title' }, title));
    const value = el('span', { class: 'status-fold-value' });
    summary.appendChild(value);
    details.appendChild(summary);
    const body = el('div', { class: 'status-fold-body' });
    details.appendChild(body);
    details.addEventListener('toggle', () => {
      if (details.open) openFolds.add(key);
      else openFolds.delete(key);
      saveStatusFolds(openFolds);
    });
    folds.set(key, { details, value });
    return { details, body, value };
  }
  function openFold(key: StatusFoldKey): void {
    const f = folds.get(key);
    if (f && !f.details.open) f.details.open = true;
  }

  const root = el('div', { 'data-testid': 'diagnostics-root', class: 'diagnostics-root status-root' });
  container.appendChild(root);

  // --- Summary card ----------------------------------------------------
  const summary = el('div', { 'data-testid': 'status-summary', class: 'status-summary', 'data-state': 'ok', role: 'status' });
  const summaryIcon = el('span', { class: 'status-summary-icon', 'aria-hidden': 'true' });
  // Static markup: a tick for all good, the board's triangle otherwise.
  summaryIcon.innerHTML =
    '<svg class="status-icon-ok" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>' +
    '<svg class="status-icon-warn" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 2 20h20L12 3z"/><path d="M12 10v4M12 17.5v.01"/></svg>';
  const summaryWords = el('div', { class: 'status-summary-words' });
  const summaryTitle = el('span', { 'data-testid': 'status-summary-title', class: 'status-summary-title' }, STATUS_ALL_GOOD_TITLE);
  const summaryLine = el('span', { 'data-testid': 'status-summary-line', class: 'status-summary-line' }, STATUS_ALL_GOOD_LINE);
  summaryWords.append(summaryTitle, summaryLine);
  summary.append(summaryIcon, summaryWords);
  root.appendChild(summary);

  // --- Checks ----------------------------------------------------------
  const rowWs = buildRow('diag-row-ws', 'OBS WebSocket');
  const rowHotkeys = buildRow('diag-row-hotkeys', 'Hotkeys');
  const rowStorage = buildRow('diag-row-storage', 'Storage');
  const rowOverlay = buildRow('diag-row-overlay', 'Overlay');
  const rowTransport = buildRow('diag-row-transport', 'Transport');
  const checklist = el('ul', { 'data-testid': 'diagnostics-checklist', class: 'diag-checklist status-checks' });
  // T8 V5: the transport row lives inside Connection settings (below);
  // "The overlay is connected" stays in this list.
  checklist.append(rowWs.row, rowHotkeys.row, rowStorage.row, rowOverlay.row);

  // The overlay's own problems, each a row of its own: they can be true at
  // the same time (Task 3.4), so each keeps its own testid. The one fix
  // button moves to the first row that shows; it does what the button in
  // "Add the overlay to a scene" does, and opens that fold.
  function problemRow(testid: string, text = ''): { row: HTMLElement; textEl: HTMLElement } {
    const row = el('li', { class: 'diag-row status-problem', 'data-state': 'warn' });
    row.appendChild(el('span', { class: 'diag-row-dot', 'aria-hidden': 'true' }));
    const body = el('div', { class: 'status-problem-body' });
    const textEl = el('span', { 'data-testid': testid, class: 'diag-row-text' }, text);
    body.appendChild(textEl);
    row.appendChild(body);
    row.hidden = true;
    return { row, textEl };
  }
  const missingRow = problemRow('status-overlay-missing', OVERLAY_MISSING_TEXT);
  const oldCopyRow = problemRow('add-overlay-old-copy', OVERLAY_OLD_COPY_TEXT);
  const settingsIssuesRow = problemRow('add-overlay-settings-issues');
  const eyeOffRow = problemRow('add-overlay-eye-off', OVERLAY_EYE_OFF_TEXT);
  const multiSourceRow = problemRow('add-overlay-multi-source');
  checklist.append(missingRow.row, oldCopyRow.row, settingsIssuesRow.row, eyeOffRow.row, multiSourceRow.row);
  const rowFixBtn = button('status-overlay-fix', ADD_OVERLAY_FIX_LABEL, { extraClass: 'status-fix' });
  root.appendChild(checklist);
  const addOverlaySettingsIssues = settingsIssuesRow.textEl;
  const addOverlayMultiSource = multiSourceRow.textEl;

  // --- Fold: Add the overlay to a scene ----------------------------------
  // Task 2.12 + Ruling A: the button is scan-driven ("Add overlay to my
  // scene" when nothing exists, "Fix the overlay" with a confirmation
  // naming what changes when one is in this scene, "Add overlay to this
  // scene" when one is only in another). Busy state is a shared lock with
  // the Live tab's mirror.
  const overlayFold = fold('overlay', 'Add the overlay to a scene');
  const addOverlayBtn = button('add-overlay', ADD_OVERLAY_CHECKING_LABEL);
  overlayFold.body.appendChild(addOverlayBtn);
  const addOverlayNote = el('div', { 'data-testid': 'add-overlay-note', class: 'diag-note' });
  addOverlayNote.hidden = true;
  overlayFold.body.appendChild(addOverlayNote);
  overlayFold.body.appendChild(el('div', { 'data-testid': 'add-overlay-url-note', class: 'diag-note' }, ADD_OVERLAY_URL_NOTE));
  const addOverlayRetryBtn = button('add-overlay-retry', 'Check again');
  addOverlayRetryBtn.hidden = true;
  overlayFold.body.appendChild(addOverlayRetryBtn);
  const fixConfirmBox = el('div', { 'data-testid': 'add-overlay-fix-confirm', class: 'confirm-box' });
  const fixConfirmText = el('span', { 'data-testid': 'add-overlay-fix-text' });
  const fixApplyBtn = button('add-overlay-fix-apply', 'Apply');
  const fixCancelBtn = button('add-overlay-fix-cancel', 'Cancel');
  fixConfirmBox.append(fixConfirmText, fixApplyBtn, fixCancelBtn);
  fixConfirmBox.hidden = true;
  overlayFold.body.appendChild(fixConfirmBox);
  const addOverlayConfirm = el('div', { 'data-testid': 'add-overlay-confirm', class: 'copy-confirm' });
  addOverlayConfirm.hidden = true;
  overlayFold.body.appendChild(addOverlayConfirm);
  const addOverlayError = el('div', { 'data-testid': 'add-overlay-error', class: 'field-error' });
  addOverlayError.hidden = true;
  overlayFold.body.appendChild(addOverlayError);

  // Ruling B: the manual path's address carries `?pw=`, unlike the one the
  // button writes, so it says so. T9: the field shows the password masked;
  // the copy holds the real one.
  overlayFold.body.appendChild(el('div', { class: 'status-sub' }, ADD_OVERLAY_BY_HAND_TEXT));
  const overlayUrlRow = el('div', { class: 'diag-url-row' });
  const overlayUrlInput = el('input', {
    'data-testid': 'diag-overlay-url',
    type: 'text',
    readonly: 'readonly',
    'aria-label': 'Overlay address, password hidden',
  }) as HTMLInputElement;
  // T9: the full address, password included, lives only here; the field
  // shows it masked. Every copy path (the button, Cmd/Ctrl+C, a native copy)
  // takes this one.
  let overlayFullUrl = '';
  setFieldCopyText(overlayUrlInput, () => overlayFullUrl);
  overlayUrlRow.appendChild(overlayUrlInput);
  const copyOverlayUrlBtn = button('diag-copy-overlay-url', 'Copy overlay URL (with password)');
  overlayUrlRow.appendChild(copyOverlayUrlBtn);
  overlayFold.body.appendChild(overlayUrlRow);
  root.appendChild(overlayFold.details);

  // --- Fold: Connection settings -----------------------------------------
  const connFold = fold('connection', 'Connection settings');
  const connChecks = el('ul', { class: 'diag-checklist status-checks status-conn-checks' });
  connChecks.appendChild(rowTransport.row);
  connFold.body.appendChild(connChecks);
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
  connFold.body.appendChild(settingsRow);

  const settingsError = el('div', { 'data-testid': 'diag-settings-error', class: 'field-error' });
  settingsError.hidden = true;
  connFold.body.appendChild(settingsError);

  const settingsPasteError = el('div', { 'data-testid': 'settings-paste-error', class: 'field-error' });
  settingsPasteError.hidden = true;
  connFold.body.appendChild(settingsPasteError);

  connFold.body.appendChild(el('div', { class: 'status-sub' }, 'This panel’s address, for adding it to OBS again'));
  const dockUrlRow = el('div', { class: 'diag-url-row' });
  const dockUrlInput = el('input', {
    'data-testid': 'diag-dock-url',
    type: 'text',
    readonly: 'readonly',
    'aria-label': 'Panel address',
  }) as HTMLInputElement;
  dockUrlInput.value = location.href;
  dockUrlRow.appendChild(dockUrlInput);
  const copyDockUrlBtn = button('diag-copy-dock-url', 'Copy dock URL');
  dockUrlRow.appendChild(copyDockUrlBtn);
  connFold.body.appendChild(dockUrlRow);
  root.appendChild(connFold.details);

  portInput.addEventListener('input', () => {
    settingsPortRaw = portInput.value;
    updateOverlayUrl();
  });
  passwordInput.addEventListener('input', () => {
    settingsPassword = passwordInput.value;
    // Review fix: the operator typing here IS them acting on a stale
    // "Paste is blocked" hint — it must disappear immediately.
    settingsPasteError.hidden = true;
    updateOverlayUrl();
  });
  saveBtn.addEventListener('click', () => {
    // Review fix: Save is the other moment a stale paste-error hint must
    // clear.
    settingsPasteError.hidden = true;
    const port = parsePort(portInput.value);
    if (port === null) {
      settingsError.hidden = false;
      settingsError.textContent = 'Enter a port between 1 and 65535.';
      return;
    }
    settingsError.hidden = true;
    // Task 3.0 — a reset in flight refuses the save (main.ts's
    // `resetInFlight` guard) and hands back a note instead.
    const refusal = opts.onSaveSettings(port, passwordInput.value);
    if (refusal !== null) {
      settingsError.hidden = false;
      settingsError.textContent = refusal;
    }
  });

  // OBS's Custom Browser Dock never delivers Cmd/Ctrl+V to page content, so
  // this is the operator's only way to get a copied password into the field.
  // On a blocked, unsettled or empty read the field is left untouched and an
  // inline hint takes over — never a silent no-op.
  passwordPasteBtn.addEventListener('click', () => {
    settingsPasteError.hidden = true;
    void pasteIntoField(passwordInput, {
      onBlocked: () => {
        settingsPasteError.hidden = false;
        settingsPasteError.textContent = CLIPBOARD_BLOCKED_TEXT;
      },
      onFilled: () => {
        settingsPasteError.hidden = true;
      },
    });
  });

  // --- Fold: Recent events -----------------------------------------------
  const eventsFold = fold('events', 'Recent events');
  const logEl = el('div', { 'data-testid': 'diag-log', class: 'diag-log' });
  eventsFold.body.appendChild(logEl);
  root.appendChild(eventsFold.details);

  // --- Footer: copy details, version, reset --------------------------------
  const footer = el('div', { class: 'status-footer' });
  const copyLogBtn = button('diag-copy-log', 'Copy details for a helper', { extraClass: 'status-copy' });
  footer.appendChild(copyLogBtn);
  const copyConfirm = el('span', { 'data-testid': 'copy-confirm', class: 'copy-confirm' }, 'Copied!');
  copyConfirm.hidden = true;
  // Review fold-in (L4 / AC 23): a denied clipboard write shows the
  // select-to-copy fallback, never nothing.
  const copyFallback = el('div', { 'data-testid': 'copy-fallback', class: 'field-error' }, COPY_BLOCKED_TEXT);
  copyFallback.hidden = true;
  footer.append(copyConfirm, copyFallback);

  // T10: setup opens by itself only once; this brings it back on purpose,
  // with or without presets saved.
  if (opts.onRunFirstRun !== undefined) {
    const runFirstRun = opts.onRunFirstRun;
    const again = button('diag-run-first-run', RUN_FIRST_RUN_LABEL, { extraClass: 'status-first-run' });
    again.addEventListener('click', () => runFirstRun());
    footer.appendChild(again);
  }

  const footLine = el('div', { class: 'status-foot-line' });
  footLine.appendChild(el('span', { 'data-testid': 'diag-version', class: 'status-version' }, `Version ${VERSION}`));
  const resetAllBtn = button('diag-reset-all', 'Reset everything', { extraClass: 'status-reset' });
  footLine.appendChild(resetAllBtn);
  footer.appendChild(footLine);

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
  footer.appendChild(resetAllConfirmBox);

  // Shown once, right after a reset-all reboot lands back on this pane — an
  // in-memory flag passed through this mount's options, since storage was
  // just wiped.
  const resetAllDone = el('div', { 'data-testid': 'diag-reset-done', class: 'copy-confirm' }, RESET_ALL_DONE_TEXT);
  resetAllDone.hidden = !(opts.justReset ?? false);
  footer.appendChild(resetAllDone);
  root.appendChild(footer);

  /** The port the URL PREVIEW is showing right now — add-overlay must write from the same source of truth. */
  function currentPort(): number {
    return parsePort(settingsPortRaw) ?? opts.initialSettings.wsPort;
  }

  // Whether `add-overlay-error` is showing the SCAN's own inconclusive
  // message (as opposed to an action's error).
  let scanErrorShown = false;


  function updateAddOverlayUi(): void {
    const state = addOverlayButtonState(opts.client);
    addOverlayBtn.textContent = state.label;
    addOverlayBtn.disabled = state.disabled;
    addOverlayNote.hidden = state.note === null;
    addOverlayNote.textContent = state.note ?? '';
    // Task 3.4 (AC 29/30) — the same shared state the button label comes
    // from, so a row can never disagree with what the button will do.
    oldCopyRow.row.hidden = !state.oldCopy;
    settingsIssuesRow.row.hidden = state.settingsIssues.length === 0;
    addOverlaySettingsIssues.textContent =
      state.settingsIssues.length === 0 ? '' : `The overlay’s settings need fixing: ${state.settingsIssues.join('; ')}`;
    eyeOffRow.row.hidden = !state.eyeOff;
    multiSourceRow.row.hidden = state.multiSourceWarning === null;
    addOverlayMultiSource.textContent = state.multiSourceWarning ?? '';
    missingRow.row.hidden = !(state.intent === 'create' || state.intent === 'attach');
    addOverlayRetryBtn.hidden = !state.retry;
    if (state.retryMessage !== null) {
      addOverlayError.hidden = false;
      addOverlayError.textContent = state.retryMessage;
      scanErrorShown = true;
    } else if (scanErrorShown) {
      addOverlayError.hidden = true;
      scanErrorShown = false;
    }
    // A confirmation that is no longer about the current verdict must not
    // linger with an Apply button that would now do something else.
    if (state.intent !== 'fix') fixConfirmBox.hidden = true;

    // The row's fix: in the first problem row that the button can fix.
    const fixable =
      state.intent === 'fix'
        ? [oldCopyRow, settingsIssuesRow].find((r) => !r.row.hidden)
        : state.intent !== null && !missingRow.row.hidden
          ? missingRow
          : undefined;
    if (fixable) {
      rowFixBtn.textContent = state.intent === 'fix' ? ADD_OVERLAY_FIX_LABEL : state.label;
      rowFixBtn.disabled = state.disabled;
      const body = fixable.row.querySelector('.status-problem-body');
      if (body && rowFixBtn.parentElement !== body) body.appendChild(rowFixBtn);
      rowFixBtn.hidden = false;
    } else {
      rowFixBtn.hidden = true;
    }
    // T8 V5: the fold rows show only their chevron (no cut-off summaries).
  }

  const unsubAddOverlayBusy = onAddOverlayBusyChange(() => {
    updateAddOverlayUi();
    reportChecks();
  });
  const unsubOverlayScan = onOverlayScanChange(() => {
    updateAddOverlayUi();
    reportChecks();
  });
  // Ruling A item 1: seed the verdict at mount and on every (re)identify.
  const unsubScanOnIdentify = opts.client.on('identified', () => {
    void refreshOverlayScan(opts.client);
  });

  // T8 part 6 (T6 Q3): the overlay's rows refresh by themselves when OBS
  // says its settings, its eye or the scene changed, with no Check again.
  // The command channel's own InputSettingsChanged (every key press) is not
  // about the overlay, so only overlay sources count. Bursts coalesce, and
  // an event during a scan asks for one more scan after it.
  let rescanTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleRescan(): void {
    if (rescanTimer !== null) clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
      rescanTimer = null;
      if (isOverlayScanInFlight()) {
        void refreshOverlayScan(opts.client).then(() => refreshOverlayScan(opts.client));
      } else {
        void refreshOverlayScan(opts.client);
      }
    }, 250);
  }
  const unsubObsEvents = opts.client.onEvent((eventType, eventData) => {
    const data = (eventData ?? {}) as Record<string, unknown>;
    const scan = getOverlayScan(opts.client);
    const matches = scan !== null && scan.status !== 'unknown' ? scan.allMatches : [];
    const isOverlayName = (n: unknown): boolean => typeof n === 'string' && matches.includes(n);
    switch (eventType) {
      case 'InputSettingsChanged': {
        const settings = data.inputSettings as Record<string, unknown> | undefined;
        const url = typeof settings?.url === 'string' ? settings.url : '';
        if (isOverlayName(data.inputName) || url.includes(OVERLAY_URL_MARKER)) scheduleRescan();
        break;
      }
      case 'InputCreated':
        if (data.inputKind === BROWSER_SOURCE_KIND) scheduleRescan();
        break;
      case 'InputRemoved':
      case 'InputNameChanged':
        if (isOverlayName(data.inputName) || isOverlayName(data.oldInputName)) scheduleRescan();
        break;
      case 'SceneItemEnableStateChanged':
      case 'SceneItemCreated':
      case 'SceneItemRemoved':
        if (scan !== null && scan.status !== 'unknown' && data.sceneName === scan.sceneName) scheduleRescan();
        break;
      case 'CurrentProgramSceneChanged':
        scheduleRescan();
        break;
      default:
        break;
    }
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
    // runAddOverlay() flips the shared busy lock synchronously, which
    // disables this button and the Live tab's mirror at once.
    void runAddOverlay(opts.client, intent, currentPort()).then(applyAddOverlayResult);
  }

  function onAddOverlayClick(): void {
    const state = addOverlayButtonState(opts.client);
    if (state.intent === null) return;
    if (state.intent === 'fix') {
      // Ruling A item 3: the only path that reconfigures a source the
      // operator already owns names exactly what it will change first.
      const scan = getOverlayScan(opts.client);
      addOverlayConfirm.hidden = true;
      addOverlayError.hidden = true;
      fixConfirmText.textContent = scan ? fixOverlayConfirmText(scan, currentPort()) : '';
      fixConfirmBox.hidden = false;
      return;
    }
    startAddOverlay(state.intent);
  }
  addOverlayBtn.addEventListener('click', onAddOverlayClick);
  rowFixBtn.addEventListener('click', () => {
    // The result and any confirmation show in the fold, so open it.
    openFold('overlay');
    onAddOverlayClick();
    (fixConfirmBox.hidden ? addOverlayBtn : fixConfirmBox).scrollIntoView({ block: 'nearest' });
  });
  fixApplyBtn.addEventListener('click', () => startAddOverlay('fix'));
  fixCancelBtn.addEventListener('click', () => {
    fixConfirmBox.hidden = true;
  });
  addOverlayRetryBtn.addEventListener('click', () => {
    addOverlayError.hidden = true;
    void refreshOverlayScan(opts.client);
  });

  /** Copied / Copy blocked show under the button that was pressed. */
  function placeCopyNotes(after: HTMLElement): void {
    const anchor = after.closest('.diag-url-row') ?? after;
    if (anchor.nextElementSibling !== copyConfirm) anchor.after(copyConfirm, copyFallback);
  }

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
      // Selection is a nicety on top of the visible hint.
    }
  }

  async function copyText(text: string, fallbackSource: HTMLInputElement | HTMLElement, pressed: HTMLElement): Promise<void> {
    placeCopyNotes(pressed);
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
    void copyText(overlayFullUrl, overlayUrlInput, copyOverlayUrlBtn);
  });
  copyDockUrlBtn.addEventListener('click', () => {
    void copyText(dockUrlInput.value, dockUrlInput, copyDockUrlBtn);
  });

  function updateOverlayUrl(): void {
    const port = parsePort(settingsPortRaw);
    if (port === null) return; // keep the last valid preview displayed
    overlayFullUrl = overlayUrlFor(port, settingsPassword);
    overlayUrlInput.value = overlayUrlMaskedFor(port, settingsPassword);
  }

  // Review fix (Minor 5): a selection the operator made inside the log must
  // survive the next poll tick.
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
      ['Hotkeys', rowHotkeys],
    ];
    const checklistText = rows.map(([label, r]) => `${label}: ${r.row.dataset.state}. ${r.textEl.textContent}`).join('\n');
    // Task 3.4 (AC 29/30) — the same shared state the rows render from, so a
    // remote helper sees the exact mismatches the operator sees.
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
      `Summary: ${summaryTitle.textContent ?? ''}. ${summaryLine.textContent ?? ''}`,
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
    // The log is the manual fallback: it holds the same lines and is
    // selectable. Open its fold so the selection can be seen.
    if (!navigator.clipboard) openFold('events');
    void copyText(buildDiagnosticsText(), logEl, copyLogBtn).then(() => {
      if (!copyFallback.hidden) openFold('events');
    });
  });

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
    // The whole sequence (stop the old stack, clear storage, await the
    // mirror clear, re-boot) is owned by main.ts's `onResetAll`.
    void opts.onResetAll().catch((err) => {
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

    const hotkeysResult = hotkeysRowState(opts.client.state, opts.bridgeSeenAt(), hotkeyStaleMs, opts.keyHint?.() ?? null);
    setRow(rowHotkeys, hotkeysResult.state, hotkeysResult.text);

    updateAddOverlayUi();
  }

  const isProblem = (r: RowHandle): boolean => r.row.dataset.state === 'warn' || r.row.dataset.state === 'fail';

  // T8 V5 (Q11): "Checking" while the panel starts: until OBS has answered
  // and every row has its first result, within the same grace period the
  // Live tab gives a connection. A start that settles cleanly goes straight
  // to All good; a real problem shows its count when the grace runs out. A
  // wrong password is known at once, so it never waits.
  const mountedAt = Date.now();
  const checkingNow = (toCheck: number): boolean =>
    toCheck > 0 && opts.client.state !== 'auth-failed' && Date.now() - mountedAt < CONNECTION_GRACE_MS;
  const graceTimer = setTimeout(() => {
    updateChecklist();
    reportChecks();
  }, CONNECTION_GRACE_MS + 50);

  // T8 V5 (Q10): Connection settings says "Not connected" and opens by
  // itself while OBS is not connected (once per drop, so the operator can
  // still close it).
  let connWasDown = false;
  function updateConnectionFold(checking: boolean): void {
    const down = !checking && opts.client.state !== 'identified';
    connFold.value.textContent = down ? STATUS_CONN_NOT_CONNECTED : '';
    if (down && !connWasDown) openFold('connection');
    connWasDown = down;
  }

  // The summary card and the Status tab's dot read the same count.
  let lastReportedChecks = -1;
  function reportChecks(): void {
    const overlayProblems = [oldCopyRow, settingsIssuesRow, eyeOffRow, multiSourceRow].filter((r) => !r.row.hidden).length;
    // "Not in this scene" only counts on its own when the overlay row does
    // not already say the overlay is missing.
    const missing = !missingRow.row.hidden && !isProblem(rowOverlay) ? 1 : 0;
    const rows = [rowStorage, rowWs, rowTransport, rowOverlay, rowHotkeys].filter(isProblem).length;
    const toCheck = rows + overlayProblems + missing;

    const checking = checkingNow(toCheck);
    updateConnectionFold(checking);
    if (checking) {
      summary.dataset.state = 'checking';
      summaryTitle.textContent = STATUS_CHECKING_TITLE;
      summaryLine.textContent = STATUS_CHECKING_LINE;
      if (lastReportedChecks !== 0) {
        lastReportedChecks = 0;
        opts.onChecksChange?.(0);
      }
      return;
    }

    summary.dataset.state = toCheck === 0 ? 'ok' : 'warn';
    summaryTitle.textContent = toCheck === 0 ? STATUS_ALL_GOOD_TITLE : `${toCheck} ${toCheck === 1 ? 'thing' : 'things'} to check`;
    let line = STATUS_ALL_GOOD_LINE;
    if (toCheck > 0) {
      if (isProblem(rowStorage)) line = STATUS_LINE_STORAGE;
      else if (isProblem(rowWs)) line = STATUS_LINE_WS;
      else if (isProblem(rowOverlay) || overlayProblems + missing > 0) line = STATUS_LINE_OVERLAY;
      else if (isProblem(rowHotkeys)) line = STATUS_LINE_KEYS;
      else line = STATUS_LINE_LINK;
    }
    summaryLine.textContent = line;

    if (toCheck === lastReportedChecks) return;
    lastReportedChecks = toCheck;
    opts.onChecksChange?.(toCheck);
  }

  function refresh(): void {
    updateChecklist();
    reportChecks();
    updateLog();
    updateOverlayUrl();
    // Ruling A item 1: a tab activation re-establishes the verdict too.
    void refreshOverlayScan(opts.client);
  }

  const unsubBus = opts.bus.onMessage((m: BusMessage) => {
    if (m.kind === 'hello' || m.kind === 'overlay-status') {
      lastOverlaySeenAt = Date.now();
    }
  });

  // Every 2 s. The checks are re-read while the tab is hidden too (a few
  // text nodes), so the Status tab's dot stays current from Live; the log
  // waits for the tab.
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
      unsubObsEvents();
      if (rescanTimer !== null) clearTimeout(rescanTimer);
      clearTimeout(graceTimer);
      clearInterval(pollHandle);
      if (copyConfirmTimer !== null) clearTimeout(copyConfirmTimer);
      // A settings-save reconnect mounts a fresh view into the same
      // container, so clear it or every testid would appear twice.
      container.innerHTML = '';
    },
  };
}
