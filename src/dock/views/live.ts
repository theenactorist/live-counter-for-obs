// Live view (Task 2.5) — renders from SessionController's ControllerState +
// the Bus's message stream. This is the operator's primary screen: counting,
// jump, undo/reverse/reset, show/hide, automatic-mode controls, and the
// end-session flow. Presets/Setup land in Task 2.6 — this view has no
// knowledge of either.
//
// Rendering strategy: a single `render()` rebuilds the mounted container's
// entire subtree from (controller.getState(), local UI state) on every
// controller notification (including automatic-mode ticks, up to several
// times a second) and local UI interaction (jump typing, confirm dialogs).
// Playwright drives every interaction through a fresh `getByTestId(...)`
// locator lookup, which always finds the current element instance — but a
// real operator can be mid-keystroke in `jump-input` when an unrelated
// automatic tick fires a re-render, so `render()` captures the focused
// element's `data-testid` (+ selection range, for text inputs) before
// tearing down the subtree and restores it afterward (fix round 1, Task 2.5
// review, Critical 2) — otherwise every re-render silently stole focus back
// to nothing, dropping keystrokes.
//
// The exception is a controller update that only moves the count, which is
// what an automatic tick does (2026-09-25 review, item 8). Rebuilding the
// pane on every tick replaced the button under a press that was still held
// down, so that click never fired. `onControllerUpdate()` patches the
// count-dependent elements in place for that one case; every other change
// still goes through `render()`.
//
// The other render trigger that does NOT go through `render()` at all is the
// once-a-second overlay-silence poll (`updateOverlayBanner()`): it toggles
// only the `banner-overlay` element in place, because a full rebuild purely
// on a timer — with nothing else about the state having changed — has no
// reason to exist and is exactly the kind of "helpful" background mutation
// that stole focus in the first place.
//
// Escaping discipline: every dynamic string this view renders (values,
// labels, progress text) is engine-produced or operator-typed-into-a-number-
// field; nothing here is arbitrary preset/template text (that lands in Task
// 2.6, which owns its own escaping discipline). Still, every dynamic string
// is written via `textContent`/`.value`, never `innerHTML`, so this view
// never becomes an injection point even once preset titles start flowing
// through `session.presetId`-adjacent UI later.
import type { Session, Command, Preset } from '../../engine/types.js';
import { rangeOf } from '../../engine/types.js';
import { progressLabel, formatValue, progressPercent } from '../../engine/format.js';
import { splitTemplate } from '../../shared/template-content.js';
import type { SessionController, ControllerState } from '../controller.js';
import type { Bus, BusMessage } from '../../protocol/bus.js';
import { generateNonce } from '../../protocol/bus.js';
import type { ObsWsClient } from '../../protocol/obsws-client.js';
import type { DockSettings } from '../../protocol/persistence.js';
import { chipFrom, liveSafetyArmed, type LiveStatusTracker, type LiveStatusSnapshot, type ChipState } from '../live-status.js';
import { barFrom, type BarView } from '../status-bar.js';
import {
  addOverlayButtonState,
  fixOverlayConfirmText,
  getOverlayScan,
  onAddOverlayBusyChange,
  onOverlayScanChange,
  refreshOverlayScan,
  runAddOverlay,
  OVERLAY_EYE_OFF_TEXT,
  OVERLAY_OLD_COPY_TEXT,
  type AddOverlayResult,
  type OverlayIntent,
} from '../diagnostics.js';
// Task 2.19 fix wave (review, M-9) — imported directly from clipboard-keys.ts
// (the single home for both), not indirected through diagnostics.ts's own
// settings-paste-only usage of them.
import { pasteIntoField, CLIPBOARD_BLOCKED_TEXT } from '../clipboard-keys.js';
import { CONNECTION_GRACE_MS } from '../connection-grace.js';
import { el, button, captureFocus, restoreFocus, parsePort, DEFAULT_WS_PORT } from './dom.js';

export interface LiveViewHandle {
  destroy(): void;
  /** T8: repaint now (main.ts calls it when the reported +1 key changes). */
  refresh(): void;
}

// How long the "overlay not rendering" banner waits without a hello/
// overlay-status bus message before it shows (locked in the brief at 10s).
// Overridable via mountLiveView's opts (main.ts wires this to the
// `?overlaySilenceMs=` test seam) so Playwright specs don't need to wait out
// a real 10s window.
const OVERLAY_SILENCE_MS = 10_000;
// Poll tick for the overlay-silence banner (it has no other event to hang
// off of — nothing about the bus or the controller "ticks" once a second on
// its own). Deliberately does NOT call the full render() — see the module
// doc comment above. Task 2.12 reuses this SAME tick to refresh the Connect
// card's state line (see the module doc comment addition below) instead of
// adding a second timer.
const BANNER_POLL_MS = 1000;

// Task 2.12 (one-card connect flow) — how long the Connect card shows
// "Connecting…" before giving up and calling it unreachable. Shared with
// main.ts's banner-ws via connection-grace.ts (review fold-in, Minor: was
// two hand-synced 3000s) so the card's own verdict and the shell-wide
// banner-ws never visibly disagree about when a connection attempt has gone
// on "too long".
const CONNECT_GRACE_MS = CONNECTION_GRACE_MS;
const CONNECT_UNREACHABLE_TEXT = 'OBS WebSocket server is off. Tools → WebSocket Server Settings → Enable, then Retry.';
const CONNECT_AUTH_FAILED_TEXT = "That password wasn't accepted. Copy it from Show Connect Info.";
const CONNECT_CONNECTING_TEXT = 'Connecting…';

// Task 3.3 (AC 14) — the live-safety confirm's two locked variants (brief).
// Which one shows is entirely a property of the CURRENT liveSafetyArmed
// snapshot at render time (see `renderSafetyConfirm` below): the primary
// variant whenever the merged `active` fact is definitely `true` (the source
// really is live in Program), the Studio-mode-off variant for the OTHER way
// `liveSafetyArmed` can be true — nothing can say either way AND Studio Mode
// itself is off, so "no evidence" cannot be treated as safe.
const SAFETY_TEXT_LIVE = 'The counter source is live in Program. This change is visible to your audience immediately.';
const SAFETY_TEXT_STUDIO_OFF =
  "Studio Mode is off and the counter's live state is unknown. This change may be visible immediately.";

interface LiveUiState {
  jumpOpen: boolean;
  jumpValue: string;
  resetConfirmOpen: boolean;
  endConfirmOpen: boolean;
  recoveredDismissed: boolean;
  // Task 3.3 (AC 14) — the live-safety blocking confirm gating Show/Reset/
  // Jump while `liveSafetyArmed()` and not yet acknowledged this session.
  safetyConfirmOpen: boolean;
}

// Task 2.12 — the Connect card's own local form state (kept separate from
// LiveUiState above: this is the one-card-connect feature's own concern, not
// the counting session's). `portRaw`/`password` mirror the live <input>
// values the same way jump-input's `ui.jumpValue` does, so a value the
// operator typed survives the periodic render() the card's state line needs
// (see CONNECT_GRACE_MS above) without needing anything beyond the existing
// capture/restore focus mechanism.
interface ConnectUiState {
  portRaw: string;
  password: string;
  pasteErrorVisible: boolean;
  portErrorVisible: boolean;
}

// Task 2.12 — the Live-empty state's mirror of Diagnostics' add-overlay
// button (controller clarification: reachable without a trip to the
// Diagnostics tab, completing the "one paste + two clicks" flow — Connect,
// then Add overlay). Uses a DISTINCT testid (`live-add-overlay`) from
// Diagnostics' own `add-overlay` (not `add-overlay` itself): both views stay
// mounted simultaneously (main.ts mounts every tab's view at boot(), only
// toggling `pane.hidden`), so sharing one testid would make every
// `getByTestId('add-overlay')` lookup ambiguous (a strict-mode violation)
// the instant both panes exist in the DOM at once — which is always, here.
// The underlying request logic (`runAddOverlay`) and the scan that decides
// what the button even SAYS (`addOverlayButtonState`) are still the single
// shared implementation; only the DOM wiring differs per view, same as each
// view already keeping its own local `el()`/`button()` helpers.
// Gate fix wave (Ruling A): `hasOverlay` is GONE. The button's verb now comes
// from the shared, scene-aware scan (diagnostics.ts's addOverlayButtonState)
// rather than a per-view boolean that started life as `false` at every mount
// and was only ever corrected AFTER a mutation had already happened — the
// misleading-label defect this wave exists to remove. Only the two transient
// result messages and the Fix confirmation's open/closed state are local.
interface LiveAddOverlayUiState {
  confirmText: string | null;
  errorText: string | null;
  fixConfirmOpen: boolean;
}

export interface MountLiveViewOptions {
  overlaySilenceMs?: number;
  /**
   * "Is the dock's obs-websocket client identified right now?" — drives the
   * status chip's UNKNOWN state (contracts:status-chip-no-unknown). Omitted
   * = assume connected, i.e. the pre-fix SHOWING/HIDDEN-only behavior.
   */
  isConnected?: () => boolean;
  /**
   * Task 2.12 — the live obs-websocket client. Needed for the Connect
   * card's own state text (connecting/unreachable/auth-failed) and Retry
   * button, and for the Live-empty mirror of add-overlay. Omitted (as in
   * any caller that doesn't pass it) simply disables both — the view falls
   * back to the pre-2.12 plain empty state while disconnected.
   */
  client?: ObsWsClient;
  /** Seeds the Connect card's port field and the add-overlay mirror's overlay URL. */
  initialSettings?: DockSettings;
  /**
   * Persists + reboots — the EXACT SAME callback main.ts hands to the
   * Diagnostics settings form (controller clarification: "one
   * implementation, two entry points" — no second reconnect path).
   */
  onSaveSettings?: (port: number, password: string) => void;
  /**
   * Task 3.2 — the per-boot LIVE-status tracker (src/dock/live-status.ts):
   * merges the overlay's own relay layer with obs-websocket's secondary ws
   * layer into the real six-row status-chip decision table (`chipFrom`),
   * replacing the Phase 2 SHOWING/HIDDEN-by-connection-only chip. Omitted =
   * the chip always reads UNKNOWN (no tracker means no known relay/ws state
   * at all) — main.ts always passes one in production.
   */
  liveStatus?: LiveStatusTracker;
  /**
   * T8: the words under +1 naming its key ("Ctrl Option ="), from what the
   * hotkey script reports, or the system's default. `null`: show nothing
   * (the key was cleared). Omitted: no hint.
   */
  plusKeyHint?: () => string | null;
  /** T8: opens the Status tab (the not-connected board's What to check). */
  openStatus?: () => void;
  /** T8: the saved presets, for the before-a-count board. */
  loadPresets?: () => Promise<Preset[]>;
  /** T8: starts a preset (the before-a-count board's Start buttons). */
  startPreset?: (preset: Preset) => void;
  /** T8: opens Setup for a new count (+ New count). */
  openSetup?: () => void;
}

// 2026-09-25 review, item 8: true when the only thing that moved between the
// last full render and this controller update is the count. An automatic
// tick changes `currentValue` (plus the bookkeeping `revision`/`updatedAt`).
// `undoStack` is allowed too because the patch keeps Undo's disabled state
// current. Anything else, from status to visibility to a new session,
// returns false and gets the full render.
const COUNT_FIELDS: ReadonlySet<string> = new Set(['currentValue', 'undoStack', 'revision', 'updatedAt']);

function isCountOnlyChange(prev: ControllerState, next: ControllerState): boolean {
  const a = prev.session;
  const b = next.session;
  if (a === null || b === null) return false;
  if (
    next.sessionEpoch !== prev.sessionEpoch ||
    next.lastAction !== prev.lastAction ||
    next.recovered !== prev.recovered ||
    next.clamp !== prev.clamp ||
    next.initializing !== prev.initializing
  ) {
    return false;
  }
  for (const key of Object.keys(b) as (keyof Session)[]) {
    if (!COUNT_FIELDS.has(key) && a[key] !== b[key]) return false;
  }
  return true;
}

// Task 3.3 — deliberately NOT exported from live-status.ts (the brief locks
// that module's exports as-is): `liveSafetyArmed` only ever answers YES/NO,
// but choosing WHICH of the two locked confirm texts to show needs to know
// which of its two arming conditions actually fired. Mirrors the true>false>
// null merge live-status.ts's own private `mergeBool` already applies to
// `active`, restricted to just that one fact — this view has no legitimate
// reason to see `showing` at all.
function mergedActiveFromSnapshot(s: LiveStatusSnapshot): boolean | null {
  if (s.relay.active === true || s.ws.active === true) return true;
  if (s.relay.active === false || s.ws.active === false) return false;
  return null;
}

// Gate fix wave (Ruling C): "remembered for the page session only" — module
// scope, never localStorage, and deliberately OUTSIDE mountLiveView so a
// settings-save reconnect (main.ts's boot() destroys and remounts this view)
// does not push the dismissed card back in the operator's face.
let connectCardDismissed = false;

export function mountLiveView(
  container: HTMLElement,
  controller: SessionController,
  bus: Bus,
  opts: MountLiveViewOptions = {},
): LiveViewHandle {
  const silenceMs = opts.overlaySilenceMs ?? OVERLAY_SILENCE_MS;
  const isConnected = opts.isConnected ?? ((): boolean => true);

  const ui: LiveUiState = {
    jumpOpen: false,
    jumpValue: '',
    resetConfirmOpen: false,
    endConfirmOpen: false,
    recoveredDismissed: false,
    safetyConfirmOpen: false,
  };

  // Task 3.3 — "acknowledged this session" state (brief: in-memory, never
  // persisted; a dock reload re-asking is explicitly acceptable/safe-side).
  // `safetyAcked` starts false on every mount (a reload IS a fresh mount, so
  // this needs no separate reset story of its own).
  //
  // Gate fix wave (I-1/I-2) — reset (along with `ui.safetyConfirmOpen` and
  // `pendingSafetyAction` just below) by `resetSafetyState()`, called from
  // render() on either of two transitions: the session IDENTITY changing
  // (`state.sessionEpoch` — see controller.ts's own doc comment on that
  // field — ticks up only inside `startSession()`, i.e. a genuinely NEW
  // session: Presets' Restart-over-an-active-session, Setup's "Start
  // session" (Replace, over an active one), the devhook) or the session ENDING
  // (non-null -> null). Neither a plain null -> non-null check (the OLD
  // rule, I-1) nor object identity can tell "still this session" from "a new
  // one" on their own: Presets' Restart and Setup's Start both replace an
  // ALREADY-active session without ever passing through null, and every
  // accepted dispatch (reconfigure included) replaces the `Session` object
  // wholesale regardless of whether it's the same session or not — Session
  // itself carries no id to compare (engine/types.ts). The session-END half
  // additionally clears `ui.safetyConfirmOpen`/`pendingSafetyAction` (I-2):
  // without it, a guarded action opened but never resolved (Continue/Cancel)
  // before an unguarded End stayed pending — the NEXT session's first render
  // would re-open that stale confirm unprompted, and Continuing it would
  // both replay the PRIOR session's captured dispatch closure into the new
  // one and silently grant the new session's own ack.
  //
  // `sessionWasActive`/`lastSeenSessionEpoch` both seed from whatever the
  // CONTROLLER's state already is at this exact mount (recovered session and
  // all), so a mount that starts with a session already live does not
  // mistake its own first render for either transition.
  let safetyAcked = false;
  let pendingSafetyAction: (() => void) | null = null;
  let sessionWasActive = controller.getState().session !== null;
  let lastSeenSessionEpoch = controller.getState().sessionEpoch;

  // Gate fix wave (I-1/I-2) — the one place every guard-state field resets;
  // see the doc comment on `safetyAcked` just above for exactly which two
  // transitions call this and why both fixes live in the same seam.
  function resetSafetyState(): void {
    safetyAcked = false;
    ui.safetyConfirmOpen = false;
    pendingSafetyAction = null;
  }

  // Review fix (Important 2): a settings-save reconnect (main.ts's boot())
  // tears this mount down and immediately mounts a fresh LiveViewHandle into
  // the SAME `container` — but an add-overlay call (or a clipboard paste)
  // started from THIS mount can still be awaiting a promise when that
  // happens. Without this flag, the stale continuation's own render() call
  // — which reads/writes `container` directly, not some private subtree —
  // would repaint this torn-down mount's state over the freshly-mounted
  // replacement. Set in destroy(); checked at the top of render() itself
  // (rather than sprinkled through every callback) so EVERY async
  // continuation that might otherwise touch the DOM post-teardown is
  // covered by one guard, mirroring the Task 2.6 disposed-guard pattern
  // (setup.ts's own `destroyed`) adapted to this file's single shared
  // render() entry point.
  let destroyed = false;

  // The controller state the pane currently shows, for onControllerUpdate()'s
  // count-only check. Set by every full render() and by the in-place patch.
  let lastRendered: ControllerState | null = null;

  // Task 2.12 — Connect card + its Live-empty add-overlay mirror. Whether
  // either feature is even reachable is fixed for this mount's whole
  // lifetime (main.ts always passes all three together in production; a
  // caller that omits them just gets the pre-2.12 behavior throughout).
  const connectCardEnabled = opts.client !== undefined && opts.onSaveSettings !== undefined;
  const client = opts.client;

  const connectUi: ConnectUiState = {
    portRaw: String(opts.initialSettings?.wsPort ?? DEFAULT_WS_PORT),
    password: opts.initialSettings?.wsPassword ?? '',
    pasteErrorVisible: false,
    portErrorVisible: false,
  };
  // Tracks whether the connect-password field has already received its
  // mount-time autofocus, so a periodic re-render (the card's state line
  // ticks every second — see CONNECT_GRACE_MS) never steals focus back into
  // the field a second time; the generic capture/restore mechanism below
  // handles preserving whatever the operator has ALREADY focused instead.
  let connectCardEverShown = false;
  // Wall-clock start of the current "trying to connect" window — reset
  // whenever a fresh disconnect begins (see refreshConnectTiming()) or the
  // operator clicks Retry, so "Connecting…" always gets a fresh
  // CONNECT_GRACE_MS window rather than instantly reading as unreachable.
  let connectSince = Date.now();
  let wasConnected = isConnected();

  const addOverlayUi: LiveAddOverlayUiState = {
    confirmText: null,
    errorText: null,
    fixConfirmOpen: false,
  };

  // Final gate wave, ruling B — the clamp notice the operator has already
  // waved off, held by IDENTITY (the controller mints a fresh object per
  // clamp — see ControllerState.clamp) rather than by value, so dismissing a
  // "23 -> 10" and then clamping 23 -> 10 again later still shows the second
  // one. Local to this mount, like `recoveredDismissed`: dismissing is a
  // read-receipt, not persisted state.
  let dismissedClamp: ControllerState['clamp'] = null;

  // Initialized "now" rather than 0: a freshly-mounted view with a session
  // already present must not immediately claim overlay silence before it has
  // had any chance to hear from the overlay at all.
  let lastOverlaySeenAt = Date.now();

  // Re-derives connectSince whenever a NEW disconnect begins (transition
  // from connected -> not), so the grace window always measures from the
  // most recent drop rather than however long the dock has been running.
  // Called at the top of every render() — regardless of what triggered it —
  // so the timing stays correct whether the trigger was the periodic poll,
  // a client lifecycle event, or an ordinary controller notification.
  function refreshConnectTiming(): void {
    const nowConnected = isConnected();
    if (!nowConnected && wasConnected) connectSince = Date.now();
    wasConnected = nowConnected;
  }

  function connectPhase(): 'connecting' | 'unreachable' | 'auth-failed' {
    if (client && client.state === 'auth-failed') return 'auth-failed';
    return Date.now() - connectSince >= CONNECT_GRACE_MS ? 'unreachable' : 'connecting';
  }

  function dispatch(cmd: Command): void {
    controller.dispatch(cmd);
    // controller.dispatch() calls notify() synchronously on any accepted OR
    // rejected-but-session-bearing path, which re-renders via the
    // subscription below; but a rejection with session === null (no active
    // session) does not notify, and a handful of local-UI-only follow-ups
    // (closing the jump box, etc.) are not controller state at all — so the
    // caller still re-renders explicitly afterward. Calling render() twice in
    // the common case is harmless (idempotent full rebuild).
    render();
  }

  // Task 3.3 (AC 14) — the ONE gate every guarded action (Show, Reset, Jump)
  // routes through. Armed (per the locked `liveSafetyArmed`) and not yet
  // acknowledged this session: hold `action` as the pending continuation,
  // open the confirm, and stop — `action` runs only once `safety-proceed`
  // fires it (see `renderSafetyConfirm`). Anything else (not armed; no
  // tracker at all; already acknowledged this session) runs `action`
  // immediately, exactly as if this guard were not here. No tracker
  // (`opts.liveStatus` omitted) can never be "armed" — the same
  // fail-safe-as-absent posture every other `opts.liveStatus?.` call site in
  // this file already takes.
  function guardLiveSafety(action: () => void): void {
    const snap = opts.liveStatus?.snapshot();
    if (snap && liveSafetyArmed(snap) && !safetyAcked) {
      pendingSafetyAction = action;
      ui.safetyConfirmOpen = true;
      render();
      // 2026-09-25 review, item 6: the box renders last, below Reset/End, so
      // in a short dock it can open out of sight. Bring it into view and put
      // focus on Cancel. render()'s focus restore keeps Cancel focused across
      // later re-renders. No backdrop, and +1/-1 stay usable (PRD §8.11).
      const box = container.querySelector<HTMLElement>('[data-testid="live-safety-confirm"]');
      const cancel = container.querySelector<HTMLButtonElement>('[data-testid="safety-cancel"]');
      cancel?.focus({ preventScroll: true });
      box?.scrollIntoView({ block: 'nearest' });
      return;
    }
    action();
  }

  function render(): void {
    // Review fix (Important 2) — see the `destroyed` declaration above: a
    // stale async continuation (add-overlay's `.then()`, a clipboard-paste
    // hook) firing after this mount's own destroy() must never rebuild
    // `container` again — that container is now owned by a freshly-mounted
    // replacement.
    if (destroyed) return;
    refreshConnectTiming();
    const focusSnapshot = captureFocus(container);

    const state = controller.getState();
    lastRendered = state;

    // Gate fix wave (I-1/I-2) — the ONE place both safety-guard-reset
    // transitions are detected (see `safetyAcked`'s own doc comment above):
    // every full render() reads controller.getState() here anyway, so this
    // is a free, always-current check rather than a second subscription.
    // `sessionIdentityChanged` fires on a genuinely NEW session (Presets
    // Restart, Setup Start, the devhook — anything that bumps
    // `sessionEpoch`), NOT on an ordinary dispatch continuing the same one
    // (reconfigure included — those replace `session` with a new object too,
    // but never bump the epoch). `sessionEnded` fires on the non-null ->
    // null transition (End) — the I-2 half, clearing a still-pending guarded
    // action/confirm before it can leak into whatever session starts next.
    const sessionIsActiveNow = state.session !== null;
    const sessionIdentityChanged = state.sessionEpoch !== lastSeenSessionEpoch;
    const sessionEnded = sessionWasActive && !sessionIsActiveNow;
    if (sessionIdentityChanged || sessionEnded) resetSafetyState();
    if (state.session?.presetId) lastPresetId = state.session.presetId;
    if (sessionEnded) loadIdlePresets();
    lastSeenSessionEpoch = state.sessionEpoch;
    sessionWasActive = sessionIsActiveNow;

    container.innerHTML = '';

    // T8: the status bar is the first thing under the tabs in every Live
    // state, as on the boards.
    container.appendChild(renderStatusBar());

    if (state.recovered && !ui.recoveredDismissed) {
      container.appendChild(renderRecoveredBanner());
    }

    // Ruling B — "Update session" applies the reconfigure and then navigates
    // the operator HERE (main.ts wires Setup's onSessionStarted to
    // tabs.activate('live')), so a clamp's explanation has to be delivered
    // here too: the operator who narrows 0-50 to 0-10 at 23 sees the on-air
    // number jump 23 -> 10, and Setup's own copy of this warning is painted
    // into a pane hidden in the very same synchronous task. Same dismissible
    // pattern as the recovered banner directly above.
    if (state.clamp !== null && state.clamp !== dismissedClamp) {
      container.appendChild(renderClampBanner(state.clamp));
    }

    const session = state.session;
    if (shouldShowOverlayBanner(session)) {
      container.appendChild(renderOverlayBanner());
    }

    // Task 2.12: while there's no active session, "useful session UI" IS the
    // empty state — so the Connect card only ever displaces THAT, never the
    // live-root counting screen a session already in progress still renders
    // regardless of connectivity (the operator keeps counting offline; the
    // status chip/banner-overlay already cover that story).
    //
    // Gate fix wave (Ruling C): ...and only until the operator says "Not
    // now". Task 2.13 made counting, presets and the overlay fully functional
    // with zero OBS, so a card with no way past it is the one screen that
    // still insists on a connection the product no longer needs. Once
    // dismissed, the normal Live UI renders with a small chip that reopens
    // the card. Dismissal lives in a module-level flag (page session only —
    // never persisted), so a settings-save remount does not resurrect a card
    // the operator already waved off.
    const cardWanted = session === null && !isConnected() && connectCardEnabled;
    if (cardWanted && !connectCardDismissed) {
      container.appendChild(renderConnectCard());
      if (!connectCardEverShown) {
        connectCardEverShown = true;
        const password = container.querySelector<HTMLInputElement>('[data-testid="connect-password"]');
        password?.focus();
      }
    } else {
      connectCardEverShown = false;
      if (cardWanted) container.appendChild(renderDisconnectedChip());
      if (session === null) {
        // Task 3.0 (carry-forward fix wave) — while `init()` is still
        // resolving (identify can take up to IDENTIFY_WAIT_MS before the
        // persistent-data mirror is even reachable — see main.ts), `session`
        // reads `null` regardless of whether a recovery is actually about to
        // land. Before `initializing` existed, that null was indistinguishable
        // from "nothing to restore, ever" and this pane said so — a real
        // "no active session" flash on every slow-identify boot, restored
        // session or not. Deliberately does NOT also gate the Connect card
        // above: that card is about connectivity, not session existence, and
        // showing it makes no claim this fix needs to correct.
        container.appendChild(state.initializing ? renderLiveRestoring() : renderLiveEmpty());
      } else {
        container.appendChild(renderLive(session, state));
      }
    }

    restoreFocus(container, focusSnapshot);
  }

  // Ruling C — the persistent way back to the card the operator dismissed.
  // Deliberately a chip rather than a banner: the point of dismissing was to
  // stop OBS setup from dominating a screen that works without it.
  function renderDisconnectedChip(): HTMLElement {
    const chip = button('obs-disconnected-chip', 'OBS not connected', { extraClass: 'obs-chip' });
    chip.title = 'Counting and the overlay work without OBS. Click to connect anyway.';
    chip.addEventListener('click', () => {
      connectCardDismissed = false;
      render();
    });
    return chip;
  }

  // Task 3.0 (carry-forward fix wave) — see the `state.initializing` check at
  // this function's one call site, above, for the full story. Deliberately
  // minimal (no Add-overlay button, no recovered/clamp banners — none of
  // those can be meaningfully true yet: `recovered`/`clamp` are still at
  // their construction defaults and `session` is still null) — this is a
  // placeholder for "don't know yet", not a second empty state to maintain.
  function renderLiveRestoring(): HTMLElement {
    const wrap = el('div', { 'data-testid': 'live-restoring', class: 'live-empty' });
    wrap.appendChild(el('div', {}, 'Restoring session…'));
    return wrap;
  }

  // T8 (board "Live, before a count"): the last used preset as one big
  // Start, the other presets each with Start, and + New count. The presets
  // load once per mount and again whenever a count ends.
  let idlePresets: Preset[] | null = null;
  let idlePresetsLoading = false;
  let lastPresetId: string | null = controller.getState().session?.presetId ?? null;
  function loadIdlePresets(): void {
    if (opts.loadPresets === undefined || idlePresetsLoading) return;
    idlePresetsLoading = true;
    void opts.loadPresets().then(
      (list) => {
        idlePresetsLoading = false;
        if (destroyed) return;
        idlePresets = list;
        if (controller.getState().session === null) render();
      },
      () => {
        idlePresetsLoading = false;
      },
    );
  }

  function presetSummary(p: Preset): string {
    const words = splitTemplate(p.template);
    const label = `${words.before}${words.after}`.replace(/\s+/g, ' ').trim();
    const range = `${p.startValue} to ${p.finishValue}, ${p.mode}`;
    return label === '' ? range : `${label}, ${range}`;
  }

  function renderIdlePresets(wrap: HTMLElement): void {
    wrap.appendChild(el('h2', { class: 'live-idle-title' }, 'Start a count'));
    const list = idlePresets ?? [];
    if (list.length > 0) {
      // Last used: the preset this panel last ran, else the most recently
      // saved one (there is no stored "last used" yet; T8 Q).
      const known = lastPresetId === null ? undefined : list.find((p) => p.id === lastPresetId);
      const first = known ?? [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]!;
      const big = button('live-start-last', '', { extraClass: 'live-start-last' });
      big.appendChild(el('span', { class: 'live-start-kicker' }, known ? 'LAST USED' : 'MOST RECENT'));
      big.appendChild(el('span', { class: 'live-start-name' }, `Start ${first.title}`));
      big.appendChild(el('span', { class: 'live-start-detail' }, presetSummary(first)));
      big.addEventListener('click', () => opts.startPreset?.(first));
      wrap.appendChild(big);

      const others = list.filter((p) => p.id !== first.id);
      if (others.length > 0) {
        wrap.appendChild(el('span', { class: 'live-section-label' }, 'OTHER PRESETS'));
        const ul = el('ul', { class: 'live-preset-list' });
        for (const p of others) {
          const li = el('li', { 'data-testid': 'live-preset-row', class: 'live-preset-row' });
          const words = el('div', { class: 'live-preset-words' });
          words.appendChild(el('span', { class: 'live-preset-name' }, p.title));
          words.appendChild(el('span', { class: 'live-preset-detail' }, `${p.startValue} to ${p.finishValue}, ${p.mode}`));
          li.appendChild(words);
          const start = button('live-preset-start', 'Start', { extraClass: 'btn-outline-gold' });
          start.addEventListener('click', () => opts.startPreset?.(p));
          li.appendChild(start);
          ul.appendChild(li);
        }
        wrap.appendChild(ul);
      }
    } else if (idlePresets !== null) {
      wrap.appendChild(el('p', { class: 'live-idle-note' }, 'No presets yet. Make a count in Setup, then save it as a preset.'));
    }
    const create = button('live-new-count', '+ New count', { extraClass: 'live-new-count' });
    create.addEventListener('click', () => opts.openSetup?.());
    wrap.appendChild(create);
  }

  function renderLiveEmpty(): HTMLElement {
    const wrap = el('div', { 'data-testid': 'live-empty', class: 'live-empty' });
    if (idlePresets === null) loadIdlePresets();
    renderIdlePresets(wrap);

    // Task 2.12 — mirrors Diagnostics' add-overlay button here so the "one
    // paste + two clicks" flow never requires a trip to the Diagnostics tab:
    // paste the password into the Connect card (1), click Connect (click 1),
    // land here once identified, click Add overlay (click 2).
    const settingsAtMount = opts.initialSettings;
    if (client !== undefined && settingsAtMount !== undefined) {
      // Gate fix wave (Ruling A): label, enabled-ness, intent and note ALL
      // come from the shared scan (diagnostics.ts's addOverlayButtonState),
      // which also folds in the SHARED `isAddOverlayBusy()` lock — so this
      // mirror and Diagnostics' own button can never disagree about what a
      // click is about to do, and neither can promise an addition when an
      // overlay already exists.
      const state = addOverlayButtonState(client);
      wrap.appendChild(el('span', { class: 'live-section-label' }, 'OVERLAY'));
      const btn = button('live-add-overlay', state.label, { disabled: state.disabled });
      btn.addEventListener('click', () => {
        addOverlayUi.confirmText = null;
        addOverlayUi.errorText = null;
        if (state.intent === null) return;
        if (state.intent === 'fix') {
          // Ruling A item 3: reconfiguring a source the operator already owns
          // is announced in full before anything is sent.
          addOverlayUi.fixConfirmOpen = true;
          render();
          return;
        }
        startAddOverlay(state.intent);
      });
      wrap.appendChild(btn);

      if (state.note !== null) {
        wrap.appendChild(el('div', { 'data-testid': 'live-add-overlay-note', class: 'diag-note' }, state.note));
      }
      // T2: mirrors Diagnostics' `add-overlay-old-copy` slot, from the same
      // shared state, with the Fix button above as the way out.
      if (state.oldCopy) {
        wrap.appendChild(el('div', { 'data-testid': 'live-add-overlay-old-copy', class: 'diag-note diag-note-warn' }, OVERLAY_OLD_COPY_TEXT));
      }
      // Task 3.4 (AC 29/30) — mirrors Diagnostics' own three note slots
      // (settings-issues/eye-off/multi-source), driven by the SAME shared
      // `addOverlayButtonState` this whole block already reads `state` from,
      // so the two views can never disagree about what they show.
      if (state.settingsIssues.length > 0) {
        wrap.appendChild(
          el(
            'div',
            { 'data-testid': 'live-add-overlay-settings-issues', class: 'diag-note diag-note-warn' },
            state.settingsIssues.join('; '),
          ),
        );
      }
      if (state.eyeOff) {
        wrap.appendChild(el('div', { 'data-testid': 'live-add-overlay-eye-off', class: 'diag-note diag-note-warn' }, OVERLAY_EYE_OFF_TEXT));
      }
      if (state.multiSourceWarning !== null) {
        wrap.appendChild(
          el('div', { 'data-testid': 'live-add-overlay-multi-source', class: 'diag-note diag-note-warn' }, state.multiSourceWarning),
        );
      }
      if (state.retry) {
        if (state.retryMessage !== null) {
          wrap.appendChild(el('div', { 'data-testid': 'live-add-overlay-error', class: 'field-error' }, state.retryMessage));
        }
        const retry = button('live-add-overlay-retry', 'Check again');
        retry.addEventListener('click', () => {
          void refreshOverlayScan(client);
        });
        wrap.appendChild(retry);
      }

      if (addOverlayUi.fixConfirmOpen && state.intent === 'fix') {
        const scan = getOverlayScan(client);
        const box = el('div', { 'data-testid': 'live-add-overlay-fix-confirm', class: 'confirm-box' });
        box.appendChild(el('span', {}, scan ? fixOverlayConfirmText(scan, currentAddOverlayPort()) : ''));
        const apply = button('live-add-overlay-fix-apply', 'Apply');
        apply.addEventListener('click', () => {
          addOverlayUi.fixConfirmOpen = false;
          startAddOverlay('fix');
        });
        const cancel = button('live-add-overlay-fix-cancel', 'Cancel');
        cancel.addEventListener('click', () => {
          addOverlayUi.fixConfirmOpen = false;
          render();
        });
        box.append(apply, cancel);
        wrap.appendChild(box);
      }

      if (addOverlayUi.confirmText !== null) {
        wrap.appendChild(el('div', { 'data-testid': 'live-add-overlay-confirm', class: 'copy-confirm' }, addOverlayUi.confirmText));
      }
      if (addOverlayUi.errorText !== null && !state.retry) {
        wrap.appendChild(el('div', { 'data-testid': 'live-add-overlay-error', class: 'field-error' }, addOverlayUi.errorText));
      }
    }

    wrap.appendChild(el('p', { class: 'live-idle-foot' }, 'If viewers can see the overlay, Live Counter asks before it starts.'));
    return wrap;
  }

  /** The port the overlay URL is written with (T2: the Fix confirm names that same URL). */
  function currentAddOverlayPort(): number {
    return parsePort(connectUi.portRaw) ?? opts.initialSettings?.wsPort ?? DEFAULT_WS_PORT;
  }

  /** Fires one of the three explicit actions and paints its outcome (Ruling A). */
  function startAddOverlay(intent: OverlayIntent): void {
    if (client === undefined) return;
    // Review fold-in: the written URL's port now comes from the SAME live
    // mirror the Connect card edits, not a value frozen at mount — so what
    // the operator last typed and what gets written can no longer diverge.
    const port = currentAddOverlayPort();
    // runAddOverlay() flips the shared busy lock synchronously before
    // returning (see diagnostics.ts) — render() right after already paints
    // this button disabled, with no separate flag needed.
    const call = runAddOverlay(client, intent, port);
    render();
    void call.then((result: AddOverlayResult) => {
      // Review fix (Important 2): this continuation can resolve AFTER a
      // settings-save reconnect has already destroy()'d this exact mount
      // (main.ts's boot() tears down + remounts every view on Save) —
      // render() itself no-ops once destroyed, but skip the state mutation
      // too so a THIRD mount woken later by some future change never
      // inherits a confirm/error message that was never actually about it.
      if (destroyed) return;
      if (result.ok) {
        addOverlayUi.confirmText =
          result.action === 'updated' ? 'Overlay settings updated' : `Overlay added to ${result.sceneName}`;
      } else {
        addOverlayUi.errorText = result.message;
      }
      render();
    });
  }

  function connectStateText(phase: ReturnType<typeof connectPhase>): string {
    switch (phase) {
      case 'auth-failed':
        return CONNECT_AUTH_FAILED_TEXT;
      case 'unreachable':
        return CONNECT_UNREACHABLE_TEXT;
      case 'connecting':
      default:
        return CONNECT_CONNECTING_TEXT;
    }
  }

  function renderConnectCard(): HTMLElement {
    const card = el('div', { 'data-testid': 'connect-card', class: 'connect-card' });
    card.appendChild(el('div', { class: 'diag-section-title' }, 'Connect to OBS'));

    const portLabel = el('label', {});
    portLabel.append('Port ');
    const portInput = el('input', { 'data-testid': 'connect-port', type: 'number', min: '1', max: '65535' }) as HTMLInputElement;
    portInput.value = connectUi.portRaw;
    portInput.addEventListener('input', () => {
      connectUi.portRaw = portInput.value;
    });
    portLabel.appendChild(portInput);
    card.appendChild(portLabel);

    const passwordLabel = el('label', {});
    passwordLabel.append('Password ');
    const passwordInput = el('input', { 'data-testid': 'connect-password', type: 'password' }) as HTMLInputElement;
    passwordInput.value = connectUi.password;
    passwordInput.addEventListener('input', () => {
      connectUi.password = passwordInput.value;
      connectUi.pasteErrorVisible = false;
      render();
    });
    passwordLabel.appendChild(passwordInput);
    card.appendChild(passwordLabel);

    // Task 2.10's paste mechanism (shared with Diagnostics — see
    // diagnostics.ts's pasteIntoField doc comment), reused rather than
    // reimplemented: OBS's Custom Browser Dock never delivers Cmd/Ctrl+V to
    // page content, so this is the operator's only way to get a copied
    // password in here at all.
    const pasteBtn = button('connect-paste', 'Paste');
    pasteBtn.addEventListener('click', () => {
      connectUi.pasteErrorVisible = false;
      void pasteIntoField(passwordInput, {
        onBlocked: () => {
          connectUi.pasteErrorVisible = true;
          render();
        },
        onFilled: () => {
          connectUi.password = passwordInput.value;
          connectUi.pasteErrorVisible = false;
          render();
        },
      });
    });
    card.appendChild(pasteBtn);

    const pasteError = el('div', { 'data-testid': 'connect-paste-error', class: 'field-error' }, CLIPBOARD_BLOCKED_TEXT);
    pasteError.hidden = !connectUi.pasteErrorVisible;
    card.appendChild(pasteError);

    const portError = el('div', { 'data-testid': 'connect-port-error', class: 'field-error' }, 'Enter a port between 1 and 65535.');
    portError.hidden = !connectUi.portErrorVisible;
    card.appendChild(portError);

    const submitBtn = button('connect-submit', 'Connect');
    submitBtn.addEventListener('click', () => {
      const port = parsePort(portInput.value);
      if (port === null) {
        connectUi.portErrorVisible = true;
        render();
        return;
      }
      connectUi.portErrorVisible = false;
      // Same reconnect path the Diagnostics settings form uses (controller
      // clarification: one implementation, two entry points) — persists via
      // DockStorage.saveSettings and reboots through main.ts's boot(),
      // which disposes the old controller/closes the old client first (Task
      // 2.5 dispose discipline), so no zombie writer survives a reconnect
      // triggered from here.
      opts.onSaveSettings?.(port, passwordInput.value);
    });
    card.appendChild(submitBtn);

    // Ruling C — the escape hatch. Counting, presets and the overlay all work
    // over Task 2.13's direct transport with no websocket at all, so the card
    // must never be the only thing on this screen with no way past it. The
    // copy states what is actually lost, so dismissing is an informed choice
    // rather than a shrug.
    const dismissBtn = button('connect-dismiss', 'Not now');
    dismissBtn.addEventListener('click', () => {
      connectCardDismissed = true;
      render();
    });
    card.appendChild(dismissBtn);
    card.appendChild(
      el(
        'div',
        { 'data-testid': 'connect-optional-note', class: 'connect-optional-note' },
        'You can count without OBS. Create a session in Setup. Connecting adds session persistence, LIVE status, Add overlay, keyboard shortcuts and Stream Deck.',
      ),
    );

    const phase = connectPhase();
    card.appendChild(el('div', { 'data-testid': 'connect-state', class: 'connect-state' }, connectStateText(phase)));

    if (phase === 'unreachable') {
      const retryBtn = button('connect-retry', 'Retry');
      retryBtn.addEventListener('click', () => {
        connectSince = Date.now();
        client?.connect();
        render();
      });
      card.appendChild(retryBtn);
    }

    return card;
  }

  function overlaySilent(): boolean {
    return Date.now() - lastOverlaySeenAt >= silenceMs;
  }

  // ONE predicate, called from both render() and the poll below — they were a
  // literal copy-paste pair, which is precisely how a suppression rule gets
  // learned in one place and not the other (code-quality:P2-Q-08).
  //
  // PRD §6 requires the overlay-disconnect banner to be suppressed when the
  // disconnect is operator-initiated (Hide) or engine-initiated (completion
  // hide): warning that "the audience may not see updates" about an overlay
  // the operator DELIBERATELY hid — directly above a status chip reading
  // HIDDEN — is noise that trains them to ignore the real thing.
  // `!hiddenByCompletion` is strictly redundant today (the engine maintains
  // hiddenByCompletion => !overlayVisible) and is kept only as defense
  // against a hand-edited/legacy record that isSession would still accept.
  function shouldShowOverlayBanner(session: Session | null): boolean {
    if (session === null) return false;
    if (!session.overlayVisible || session.hiddenByCompletion) return false;
    return overlaySilent();
  }

  // Task 3.2 — the chip's real six-row decision table (PRD §8.11), fed by
  // the LIVE-status tracker's merged relay (overlay `window.obsstudio`
  // relay, over ANY transport) + ws (obs-websocket GetSourceActive/
  // Input*StateChanged, scoped to the matched overlay source) layers, plus
  // this session's own `overlayVisible` render flag. Replaces the Phase 2
  // "unknown iff disconnected, else SHOWING/HIDDEN by overlayVisible" chip —
  // trust is now entirely the tracker's concern (each layer already reports
  // `null` when it isn't currently trustworthy; see live-status.ts), so
  // `isConnected()` no longer factors into the chip at all (it still drives
  // the Connect card and banner-ws elsewhere in this file). No tracker at
  // all (a caller that omits `opts.liveStatus`) reads as "nothing known" —
  // always UNKNOWN — the same as a tracker that has never heard from either
  // layer.
  // Gate fix wave (M-7) — `state` is typed `ChipState` (chipFrom's own return
  // type), not the widened plain `string` this signature used to declare:
  // `chipFrom` already returns the narrow union, and re-widening it here (and
  // in `applyChipToElement` below) threw away that precision through both
  // call paths for no reason — `chipEl.dataset.state` only ever holds one of
  // the five real values regardless, so the type should say so too.
  function chipFor(session: Session): { state: ChipState; text: string; detail: string | null } {
    const snap = opts.liveStatus?.snapshot() ?? {
      overlaySeen: false,
      relay: { active: null, showing: null },
      ws: { active: null, showing: null },
    };
    return chipFrom({
      overlaySeen: snap.overlaySeen,
      relay: snap.relay,
      ws: snap.ws,
      overlayVisible: session.overlayVisible,
    });
  }

  // T8: true once the OBS connection has been gone for longer than the
  // grace window (the same window the Connect card uses), so a normal boot
  // never flashes NOT CONNECTED. No client at all (a caller without OBS)
  // never reads as offline.
  function offlineNow(): boolean {
    if (client === undefined) return false;
    return !isConnected() && Date.now() - connectSince >= CONNECT_GRACE_MS;
  }

  function currentBar(): BarView {
    const session = controller.getState().session;
    return barFrom({
      hasSession: session !== null,
      offline: offlineNow(),
      chip: session === null ? 'unknown' : chipFor(session).state,
      overlayVisible: session?.overlayVisible ?? false,
    });
  }

  // T8: paints one bar view onto the bar element. Shared by renderStatusBar()
  // (a fresh element) and updateStatusBar() (the focus-safe in-place patch
  // the poll and the tracker subscription use), so the two never drift.
  // `status-chip` stays on the title, with the chip's own state and detail,
  // so everything that read the old chip still finds it.
  function paintStatusBar(bar: HTMLElement, view: BarView): void {
    const session = controller.getState().session;
    const chip = session === null ? null : chipFor(session);
    bar.dataset.kind = view.kind;
    const title = bar.querySelector<HTMLElement>('[data-testid="status-chip"]');
    const words = bar.querySelector<HTMLElement>('[data-testid="status-bar-text"]');
    if (title) {
      const label = title.querySelector<HTMLElement>('.status-bar-label');
      if (label) label.textContent = view.title;
      title.dataset.state = chip?.state ?? 'none';
      if (chip?.detail) {
        title.dataset.detail = chip.detail;
        title.title = chip.detail;
      } else {
        delete title.dataset.detail;
        title.removeAttribute('title');
      }
    }
    if (words) words.textContent = view.text;
    const showHide = bar.querySelector<HTMLButtonElement>('[data-testid="btn-show-hide"]');
    if (showHide) {
      const on = view.action === 'show' || view.action === 'hide';
      showHide.hidden = !on;
      showHide.textContent = on ? (view.actionLabel ?? '') : '';
      showHide.dataset.action = on ? (view.action ?? '') : '';
    }
    const tryNow = bar.querySelector<HTMLButtonElement>('[data-testid="bar-try-now"]');
    if (tryNow) tryNow.hidden = view.action !== 'try-now';
  }

  // Fix round 1 (Task 2.5 review, Critical 2): the once-a-second poll below
  // calls ONLY this — never the full render() — so an idle countdown to the
  // overlay-silence banner can never itself be the thing that steals focus
  // out of jump-input. Surgical: finds/creates/removes exactly the
  // banner-overlay element, in place, leaving every other node (and focus)
  // untouched.
  function updateOverlayBanner(): void {
    const session = controller.getState().session;
    const shouldShow = shouldShowOverlayBanner(session);
    const existing = container.querySelector<HTMLElement>('[data-testid="banner-overlay"]');
    if (shouldShow && !existing) {
      const anchor = container.querySelector<HTMLElement>('[data-testid="live-root"], [data-testid="live-empty"]');
      const banner = renderOverlayBanner();
      if (anchor) container.insertBefore(banner, anchor);
      else container.appendChild(banner);
    } else if (!shouldShow && existing) {
      existing.remove();
    }
  }

  function updateStatusBar(): void {
    refreshConnectTiming();
    const bar = container.querySelector<HTMLElement>('[data-testid="status-bar"]');
    if (!bar) return;
    paintStatusBar(bar, currentBar());
  }

  function renderStatusBar(): HTMLElement {
    const bar = el('div', { 'data-testid': 'status-bar', class: 'status-bar', role: 'status' });
    const words = el('div', { class: 'status-bar-words' });
    const title = el('span', { 'data-testid': 'status-chip', class: 'status-bar-title' });
    title.appendChild(el('span', { class: 'status-bar-dot', 'aria-hidden': 'true' }));
    title.appendChild(el('span', { class: 'status-bar-label' }));
    words.appendChild(title);
    words.appendChild(el('span', { 'data-testid': 'status-bar-text', class: 'status-bar-text' }));
    bar.appendChild(words);

    const showHide = button('btn-show-hide', '', { extraClass: 'status-bar-btn' });
    showHide.addEventListener('click', () => {
      const session = controller.getState().session;
      if (session === null) return;
      // Task 3.3: only the SHOW side is guarded (hiding can never surprise
      // the audience with a new visible change).
      if (session.overlayVisible) {
        dispatch({ type: 'hideOverlay', nonce: generateNonce() });
        return;
      }
      guardLiveSafety(() => dispatch({ type: 'showOverlay', nonce: generateNonce() }));
    });
    bar.appendChild(showHide);

    const tryNow = button('bar-try-now', 'Try now', { extraClass: 'status-bar-btn' });
    tryNow.addEventListener('click', () => {
      connectSince = Date.now();
      client?.connect();
      render();
    });
    bar.appendChild(tryNow);

    paintStatusBar(bar, currentBar());
    return bar;
  }

  function renderRecoveredBanner(): HTMLElement {
    const banner = el('div', { 'data-testid': 'banner-recovered', class: 'banner banner-info' });
    banner.appendChild(el('span', {}, 'Session restored. Resume when ready.'));
    const dismiss = button('recovered-dismiss', 'Dismiss');
    dismiss.addEventListener('click', () => {
      ui.recoveredDismissed = true;
      render();
    });
    banner.appendChild(dismiss);
    return banner;
  }

  // Ruling B — names BOTH values (the pre-clamp one is the whole point: the
  // new one is already on screen in `current-value`, the old one is the thing
  // that silently disappeared). `banner-warn`, matching Setup's own copy: the
  // Update itself succeeded, this is a heads-up about a side effect of that
  // success, not a rejected form.
  function renderClampBanner(clamp: { from: number; to: number }): HTMLElement {
    const dismissTarget = clamp;
    const banner = el('div', { 'data-testid': 'banner-clamped', class: 'banner banner-warn' });
    banner.appendChild(
      el('span', {}, `Value clamped ${clamp.from} → ${clamp.to}. ${clamp.from} was outside the new range.`),
    );
    const dismiss = button('clamped-dismiss', 'Dismiss');
    dismiss.addEventListener('click', () => {
      dismissedClamp = dismissTarget;
      render();
    });
    banner.appendChild(dismiss);
    return banner;
  }

  function renderOverlayBanner(): HTMLElement {
    return el(
      'div',
      { 'data-testid': 'banner-overlay', class: 'banner banner-warn' },
      'Overlay not rendering. The count continues, but the audience may not see updates.',
    );
  }

  // T8: the jump sheet's preview line. Kept under its old testid; the
  // sheet itself also names the change in plain words when on air.
  function jumpPreviewText(session: Session): string {
    const parsed = parseJumpValue(ui.jumpValue);
    return `${session.currentValue} → ${parsed !== null ? String(parsed) : '–'}`;
  }

  // T8: what the count is for, from the preset's words without {count}
  // ("HALLELUJAH × {count}" reads "HALLELUJAH ×"). Empty for a number-only
  // count, and then the line is left out.
  function labelFor(state: ControllerState): string {
    const { before, after } = splitTemplate(state.presentation?.template ?? null);
    return `${before}${after}`.replace(/\s+/g, ' ').trim();
  }

  function progressFillPct(session: Session): number {
    return progressPercent(session);
  }

  // T8: the line under the controls (boards: "Last: +1 (36 to 37). Undo
  // takes it back." / "Press +1 in time with the room."). It keeps the old
  // `action-feedback` testid, which named the last action the same way.
  function lastLineText(session: Session, state: ControllerState): string {
    const last = state.lastAction;
    if (last !== null) {
      const v = last.value;
      switch (last.label) {
        case '+1':
          return `Last: +1 (${v - 1} to ${v}). Undo takes it back.`;
        case '−1':
          return `Last: −1 (${v + 1} to ${v}). Undo takes it back.`;
        case 'Undo':
          return `Undone. The count is ${v}.`;
        case 'Jump':
          return `Last: jumped to ${v}. Undo takes it back.`;
        case 'Reset':
          return `Started again at ${v}.`;
        default:
          break;
      }
    }
    if (session.mode === 'manual') return 'Press +1 in time with the room.';
    if (session.status === 'running') return `Counts 1 every ${rateText(session.intervalSeconds)}. Put the scene in Program to go on air.`;
    if (session.status === 'paused') return `Paused at ${session.currentValue}. Press Resume to carry on.`;
    if (session.status === 'complete') return `Finished at ${session.currentValue}.`;
    return 'Press Start to begin counting.';
  }

  function rateText(seconds: number): string {
    return `${Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(2))} s`;
  }

  function renderLive(session: Session, state: ControllerState): HTMLElement {
    const root = el('div', { 'data-testid': 'live-root', class: 'live-root', 'data-mode': session.mode });
    const { lo, hi } = rangeOf(session);
    const finished = session.status === 'complete' || (session.mode === 'manual' && session.currentValue === session.finishValue);
    root.dataset.finished = finished ? 'true' : 'false';

    // Count block: label, the big number, "of 50", the bar, the chips.
    const block = el('div', { class: 'live-count-block' });
    const label = labelFor(state);
    if (label !== '') block.appendChild(el('span', { 'data-testid': 'live-label', class: 'live-label' }, label));
    const row = el('div', { class: 'live-count-row' });
    row.appendChild(el('span', { 'data-testid': 'current-value', class: 'current-value' }, formatValue(session.currentValue)));
    row.appendChild(el('span', { 'data-testid': 'live-of', class: 'live-of' }, `of ${formatValue(session.finishValue)}`));
    // The short dock's one line under the number ("of 50, manual").
    row.appendChild(
      el('span', { 'data-testid': 'live-of-short', class: 'live-of-short' }, `of ${formatValue(session.finishValue)}, ${session.mode}`),
    );
    block.appendChild(row);
    const track = el('div', { class: 'live-progress', 'aria-hidden': 'true' });
    const fill = el('div', { 'data-testid': 'live-progress-fill', class: 'live-progress-fill' });
    fill.style.width = `${progressFillPct(session)}%`;
    track.appendChild(fill);
    block.appendChild(track);
    const chips = el('div', { class: 'live-chips' });
    chips.appendChild(el('span', { 'data-testid': 'chip-direction', class: 'live-chip' }, session.direction === 'up' ? 'Counting up' : 'Counting down'));
    chips.appendChild(el('span', { 'data-testid': 'chip-mode', class: 'live-chip' }, session.mode === 'manual' ? 'Manual' : 'Automatic'));
    if (finished) {
      chips.appendChild(el('span', { 'data-testid': 'chip-state', class: 'live-chip live-chip-good' }, 'Finished'));
    } else if (session.mode === 'automatic' && session.status === 'running') {
      chips.appendChild(el('span', { 'data-testid': 'chip-state', class: 'live-chip live-chip-good' }, 'Running'));
    } else if (session.mode === 'automatic' && session.status === 'paused') {
      chips.appendChild(el('span', { 'data-testid': 'chip-state', class: 'live-chip' }, 'Paused'));
    }
    block.appendChild(chips);
    // The old one-line summary, for screen readers and every check that
    // reads it ("12 of 50 (24%), counting up, manual").
    block.appendChild(el('div', { 'data-testid': 'progress-line', class: 'sr-only' }, progressLabel(session)));
    root.appendChild(block);

    if (offlineNow()) root.appendChild(renderOfflineCard());
    if (finished) root.appendChild(renderFinishedCard(session));

    const controls = el('div', { class: 'live-controls' });
    if (session.mode === 'automatic') {
      renderAutoControls(controls, session);
    } else {
      renderManualControls(controls, session, lo, hi, finished);
    }
    root.appendChild(controls);

    root.appendChild(el('p', { 'data-testid': 'action-feedback', class: 'live-hint' }, lastLineText(session, state)));

    root.appendChild(renderLiveFooter(session, finished));

    if (ui.jumpOpen) root.appendChild(renderJumpSheet(session, lo, hi));
    if (ui.resetConfirmOpen) root.appendChild(renderResetConfirm());
    if (ui.endConfirmOpen) root.appendChild(renderEndConfirm());
    if (ui.safetyConfirmOpen) root.appendChild(renderSafetyConfirm());

    return root;
  }

  // T8 (board "Live, not connected to OBS"): counting goes on through the
  // local bus, so the overlay still gets each count (checked in real OBS,
  // see the T8 report).
  function renderOfflineCard(): HTMLElement {
    const card = el('div', { 'data-testid': 'live-offline-card', class: 'live-card' });
    card.appendChild(el('span', { class: 'live-card-title' }, 'Counting still works.'));
    card.appendChild(
      el('span', { class: 'live-card-text' }, 'The overlay still gets each count. The ON AIR light comes back when OBS is connected again.'),
    );
    return card;
  }

  // T8 (board "Live, count finished").
  function renderFinishedCard(session: Session): HTMLElement {
    const card = el('div', { 'data-testid': 'live-finished-card', class: 'live-card live-card-good' });
    const words = el('div', { class: 'live-card-words' });
    words.appendChild(el('span', { class: 'live-card-title' }, `Reached ${session.finishValue}`));
    const completion = session.completion;
    const what =
      completion.kind === 'hide'
        ? 'It hides from the screen by itself.'
        : completion.kind === 'holdThenHide'
          ? `It stays on screen for ${completion.seconds ?? 0} s, then hides.`
          : 'It stays on screen until you hide it.';
    words.appendChild(
      el('span', { class: 'live-card-text' }, `${what} You can change this in Setup, under When it reaches ${session.finishValue}.`),
    );
    card.appendChild(words);
    return card;
  }

  // The +1 key hint (T8 part 3): the key OBS really has for +1 when the
  // script reports it, else the system's default; nothing when the key was
  // cleared, or while OBS is not connected (the keys travel over the OBS
  // connection, so a hint then would promise something that cannot work).
  function plusKeyHint(): string | null {
    if (offlineNow()) return null;
    const hint = opts.plusKeyHint?.();
    return hint === undefined ? null : hint;
  }

  function renderManualControls(controls: HTMLElement, session: Session, lo: number, hi: number, finished: boolean): void {
    const atTop = session.currentValue === hi;
    const plus = button('btn-plus', '', { disabled: atTop, extraClass: 'live-big' });
    plus.setAttribute('aria-label', finished ? 'Add one, not available at the finish' : 'Add one');
    plus.appendChild(el('span', { class: 'live-big-main' }, '+1'));
    const hint = finished ? `Finished at ${session.finishValue}` : plusKeyHint();
    if (hint) plus.appendChild(el('span', { 'data-testid': 'plus-key-hint', class: 'live-big-sub' }, hint));
    plus.addEventListener('click', () => dispatch({ type: 'increment', nonce: generateNonce() }));
    controls.appendChild(plus);

    const grid = el('div', { class: 'live-grid' });
    const minus = button('btn-minus', '−1', { disabled: session.currentValue === lo, extraClass: 'live-small live-small-num' });
    minus.addEventListener('click', () => dispatch({ type: 'decrement', nonce: generateNonce() }));
    grid.appendChild(minus);
    grid.appendChild(renderUndoButton(session));
    grid.appendChild(renderJumpButton());
    controls.appendChild(grid);
  }

  function renderUndoButton(session: Session): HTMLButtonElement {
    const undo = button('btn-undo', 'Undo', { disabled: session.undoStack.length === 0, extraClass: 'live-small' });
    undo.addEventListener('click', () => dispatch({ type: 'undo', nonce: generateNonce() }));
    return undo;
  }

  function renderJumpButton(): HTMLButtonElement {
    const jump = button('btn-jump', 'Jump to', { extraClass: 'live-small live-jump' });
    jump.addEventListener('click', () => {
      ui.jumpOpen = !ui.jumpOpen;
      ui.jumpValue = '';
      render();
      if (ui.jumpOpen) {
        const input = container.querySelector<HTMLInputElement>('[data-testid="jump-input"]');
        input?.focus();
      }
    });
    return jump;
  }

  function renderAutoControls(controls: HTMLElement, session: Session): void {
    // One big button, as drawn: Pause while running, Start before the first
    // count, Resume after a pause. Testids follow the action, so `auto-pause`
    // and `auto-start` keep meaning what they always meant.
    const running = session.status === 'running';
    const complete = session.status === 'complete';
    const big = running
      ? button('auto-pause', '', { extraClass: 'live-big live-big-row' })
      : button('auto-start', '', { disabled: complete, extraClass: 'live-big live-big-row' });
    const icon = el('span', { class: running ? 'live-icon live-icon-pause' : 'live-icon live-icon-play', 'aria-hidden': 'true' });
    big.appendChild(icon);
    big.appendChild(el('span', { class: 'live-big-word' }, running ? 'Pause' : session.status === 'idle' ? 'Start' : 'Resume'));
    big.addEventListener('click', () => {
      if (running) dispatch({ type: 'pause', nonce: generateNonce() });
      else dispatch({ type: session.status === 'idle' ? 'start' : 'resume', nonce: generateNonce() });
    });
    controls.appendChild(big);

    const speed = el('div', { class: 'live-speed' });
    const slower = button('auto-slower', '−', { extraClass: 'live-small live-speed-btn' });
    slower.setAttribute('aria-label', 'Slower');
    slower.addEventListener('click', () => dispatch({ type: 'slower', nonce: generateNonce() }));
    const faster = button('auto-faster', '+', { extraClass: 'live-small live-speed-btn' });
    faster.setAttribute('aria-label', 'Faster');
    faster.addEventListener('click', () => dispatch({ type: 'faster', nonce: generateNonce() }));
    const readout = el('div', { class: 'live-speed-readout' });
    readout.appendChild(el('span', { 'data-testid': 'auto-rate', class: 'live-speed-value' }, `1 every ${rateText(session.intervalSeconds)}`));
    readout.appendChild(el('span', { class: 'live-speed-label' }, 'Speed'));
    speed.append(slower, readout, faster);
    controls.appendChild(speed);

    const grid = el('div', { class: 'live-grid' });
    // Reverse only exists while the engine drives the count (Task 2.10).
    const reverse = button('btn-reverse', 'Reverse', { extraClass: 'live-small' });
    reverse.addEventListener('click', () => dispatch({ type: 'reverse', nonce: generateNonce() }));
    grid.appendChild(reverse);
    grid.appendChild(renderUndoButton(session));
    grid.appendChild(renderJumpButton());
    controls.appendChild(grid);
  }

  // T8: the footer row. Left: the mode switch, or Start again at the finish,
  // or What to check while OBS is not connected. Right: End count.
  function renderLiveFooter(session: Session, finished: boolean): HTMLElement {
    const foot = el('div', { class: 'live-footer' });
    if (offlineNow()) {
      const check = button('live-what-to-check', 'What to check', { extraClass: 'live-link live-link-warn' });
      check.addEventListener('click', () => opts.openStatus?.());
      foot.appendChild(check);
    } else if (finished) {
      foot.appendChild(renderStartAgainButton());
    } else {
      // Labelled by the action (2026-09-25 review, DOCKUX-8).
      const toggle = button('mode-toggle', session.mode === 'manual' ? 'Switch to automatic' : 'Switch to manual', {
        extraClass: 'live-link',
      });
      toggle.addEventListener('click', () =>
        dispatch({ type: 'setMode', mode: session.mode === 'manual' ? 'automatic' : 'manual', nonce: generateNonce() }),
      );
      foot.appendChild(toggle);
    }
    const end = button('btn-end', 'End count', { extraClass: 'live-link live-link-danger' });
    end.addEventListener('click', () => {
      ui.endConfirmOpen = true;
      render();
    });
    foot.appendChild(end);
    return foot;
  }

  // T8: Start again (the old Reset, back to the start value). On the
  // finished board's footer, and inside the jump sheet the rest of the time.
  function renderStartAgainButton(extraClass = 'live-link'): HTMLButtonElement {
    const reset = button('btn-reset', 'Start again', { extraClass });
    reset.addEventListener('click', () => {
      ui.jumpOpen = false;
      guardLiveSafety(() => {
        ui.resetConfirmOpen = true;
        render();
      });
    });
    return reset;
  }

  function parseJumpValue(raw: string): number | null {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    return Number(trimmed);
  }

  function viewersCanSeeNow(): boolean {
    const bar = currentBar();
    return bar.kind === 'on-air';
  }

  // T8 (board "Live, jump to a number"): a sheet from the bottom over a dim
  // backdrop. It is its own confirmation: when viewers can see the counter
  // it says what they will see change.
  function renderJumpSheet(session: Session, lo: number, hi: number): HTMLElement {
    const layer = el('div', { 'data-testid': 'jump-sheet', class: 'sheet-layer' });
    const backdrop = el('div', { class: 'sheet-backdrop', 'aria-hidden': 'true' });
    backdrop.addEventListener('click', () => {
      ui.jumpOpen = false;
      ui.jumpValue = '';
      render();
    });
    layer.appendChild(backdrop);
    const box = el('div', { class: 'sheet jump-box', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'jump-title' });
    box.appendChild(el('h2', { id: 'jump-title', class: 'sheet-title' }, 'Jump to a number'));

    const field = el('div', { class: 'sheet-field' });
    field.appendChild(el('label', { for: 'jump-input', class: 'sheet-label' }, 'New count'));
    const input = el('input', { 'data-testid': 'jump-input', id: 'jump-input', type: 'text', inputmode: 'numeric', class: 'jump-input' }) as HTMLInputElement;
    input.value = ui.jumpValue;
    input.addEventListener('input', () => {
      ui.jumpValue = input.value;
      render();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        container.querySelector<HTMLButtonElement>('[data-testid="jump-apply"]')?.focus();
      } else if (e.key === 'Escape') {
        ui.jumpOpen = false;
        ui.jumpValue = '';
        render();
      }
    });
    field.appendChild(input);
    field.appendChild(el('span', { class: 'sheet-hint' }, `Any number from ${lo} to ${hi}.`));
    box.appendChild(field);

    const parsed = parseJumpValue(ui.jumpValue);
    const valid = parsed !== null && parsed >= lo && parsed <= hi;
    if (ui.jumpValue.length > 0 && !valid) {
      box.appendChild(el('div', { 'data-testid': 'jump-error', class: 'jump-error' }, `Enter a whole number between ${lo} and ${hi}`));
    }
    const preview = el('div', { 'data-testid': 'jump-preview', class: 'sheet-preview' }, jumpPreviewText(session));
    box.appendChild(preview);
    if (valid && viewersCanSeeNow()) {
      box.appendChild(
        el('div', { 'data-testid': 'jump-on-air', class: 'sheet-warn' }, `On air: viewers will see ${session.currentValue} change to ${parsed}.`),
      );
    }

    const actions = el('div', { class: 'sheet-actions' });
    const cancel = button('jump-cancel', 'Cancel', { extraClass: 'sheet-cancel' });
    cancel.addEventListener('click', () => {
      ui.jumpOpen = false;
      ui.jumpValue = '';
      render();
    });
    const apply = button('jump-apply', valid ? `Jump to ${parsed}` : 'Jump', { disabled: !valid, extraClass: 'sheet-go' });
    apply.addEventListener('click', () => {
      if (parsed === null || !valid) return;
      dispatch({ type: 'jump', value: parsed, nonce: generateNonce() });
      ui.jumpOpen = false;
      ui.jumpValue = '';
      render();
    });
    actions.append(cancel, apply);
    box.appendChild(actions);
    box.appendChild(renderStartAgainButton('live-link sheet-start-again'));
    layer.appendChild(box);
    return layer;
  }

  function renderResetConfirm(): HTMLElement {
    const box = el('div', { 'data-testid': 'reset-confirm', class: 'confirm-box' });
    box.appendChild(el('span', {}, 'Reset to start value?'));
    const yes = button('reset-yes', 'Yes, reset');
    yes.addEventListener('click', () => {
      ui.resetConfirmOpen = false;
      dispatch({ type: 'reset', nonce: generateNonce() });
    });
    const no = button('reset-no', 'Cancel');
    no.addEventListener('click', () => {
      ui.resetConfirmOpen = false;
      render();
    });
    box.appendChild(yes);
    box.appendChild(no);
    return box;
  }

  function renderEndConfirm(): HTMLElement {
    const box = el('div', { 'data-testid': 'end-confirm', class: 'confirm-box' });
    box.appendChild(el('span', {}, 'End session: keep the overlay showing its last value, or hide it?'));
    const keep = button('end-keep', 'End, keep overlay');
    keep.addEventListener('click', () => {
      ui.endConfirmOpen = false;
      dispatch({ type: 'endSession', keepOverlay: true, nonce: generateNonce() });
    });
    const hide = button('end-hide', 'End, hide overlay');
    hide.addEventListener('click', () => {
      ui.endConfirmOpen = false;
      dispatch({ type: 'endSession', keepOverlay: false, nonce: generateNonce() });
    });
    // 2026-09-25 review, item 1: a way back out, same as reset-no.
    const cancel = button('end-cancel', 'Cancel');
    cancel.addEventListener('click', () => {
      ui.endConfirmOpen = false;
      render();
    });
    box.appendChild(keep);
    box.appendChild(hide);
    box.appendChild(cancel);
    return box;
  }

  // Task 3.3 (AC 14) — text is picked from the CURRENT tracker snapshot at
  // render time (not one frozen when the guard first opened): both variants
  // describe "why this is armed right now", and re-deriving it here is one
  // fewer piece of state to keep in sync for the rare case that the
  // underlying fact changes while the confirm happens to still be open.
  function renderSafetyConfirm(): HTMLElement {
    const snap = opts.liveStatus?.snapshot();
    const studioModeOffVariant = snap !== undefined && snap.studioMode === false && mergedActiveFromSnapshot(snap) !== true;

    const box = el('div', { 'data-testid': 'live-safety-confirm', class: 'confirm-box' });
    box.appendChild(el('span', {}, studioModeOffVariant ? SAFETY_TEXT_STUDIO_OFF : SAFETY_TEXT_LIVE));

    const proceed = button('safety-proceed', "Continue (don't ask again this session)");
    proceed.addEventListener('click', () => {
      safetyAcked = true;
      ui.safetyConfirmOpen = false;
      const action = pendingSafetyAction;
      pendingSafetyAction = null;
      // The pending action (dispatch(showOverlay/jump), or "open the reset
      // confirm") always ends in its own render() — directly, or via
      // dispatch()'s own unconditional one — so no extra render() is needed
      // here beyond what running it already produces.
      action?.();
    });
    const cancel = button('safety-cancel', 'Cancel');
    cancel.addEventListener('click', () => {
      // "Cancel does nothing" (brief) — the pending action is dropped
      // entirely, never run, and acknowledgment is NOT granted: the very
      // next guarded action re-opens this same confirm.
      ui.safetyConfirmOpen = false;
      pendingSafetyAction = null;
      render();
    });
    box.appendChild(proceed);
    box.appendChild(cancel);
    return box;
  }

  function onKeydown(e: KeyboardEvent): void {
    // The listener is on `document` for the whole lifetime of the mount, but
    // wireTabs only toggles `pane.hidden` — so before this guard, pressing
    // '+'/'='/'-' on the Presets, Setup or Diagnostics tab (focus sitting on
    // a tab BUTTON or any <select>, and type-to-select inside a <select> or
    // a Cmd/Ctrl+'=' zoom chord makes that ordinary) mutated the ON-AIR count
    // from a screen where the count is not even rendered: the audience saw
    // the wrong number and the operator saw no feedback at all
    // (code-quality:P2-Q-07). `container` IS the live pane (main.ts passes
    // shell.panes.live), so its `hidden` flag is the exact predicate.
    if (container.hidden) return;
    const target = e.target as HTMLElement | null;
    const inField = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
    if (inField) return;
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      dispatch({ type: 'increment', nonce: generateNonce() });
    } else if (e.key === '-') {
      e.preventDefault();
      dispatch({ type: 'decrement', nonce: generateNonce() });
    }
  }

  // Item 8's in-place update: every element the count feeds, and nothing
  // else. Returns false if the pane is missing one of them (it is not showing
  // this session), so the caller falls back to render().
  function patchCount(session: Session): boolean {
    const find = <T extends HTMLElement>(testid: string): T | null =>
      container.querySelector<T>(`[data-testid="${testid}"]`);
    const value = find('current-value');
    const progress = find('progress-line');
    const undo = find<HTMLButtonElement>('btn-undo');
    if (!value || !progress || !undo) return false;

    const { lo, hi } = rangeOf(session);
    value.textContent = formatValue(session.currentValue);
    progress.textContent = progressLabel(session);
    undo.disabled = session.undoStack.length === 0;
    // T8: manual has +1/−1; automatic has neither. Both have the bar.
    const plus = find<HTMLButtonElement>('btn-plus');
    if (plus) plus.disabled = session.currentValue === hi;
    const minus = find<HTMLButtonElement>('btn-minus');
    if (minus) minus.disabled = session.currentValue === lo;
    const fill = find('live-progress-fill');
    if (fill) fill.style.width = `${progressFillPct(session)}%`;
    const preview = find('jump-preview');
    if (preview) preview.textContent = jumpPreviewText(session);
    return true;
  }

  // The single exception to the full rebuild (see the module doc comment):
  // an update that only moved the count is patched in place, so a press held
  // across an automatic tick still ends on the button it started on.
  function onControllerUpdate(): void {
    if (destroyed) return;
    const state = controller.getState();
    if (lastRendered !== null && isCountOnlyChange(lastRendered, state) && state.session !== null) {
      refreshConnectTiming();
      if (patchCount(state.session)) {
        lastRendered = state;
        return;
      }
    }
    render();
  }

  const unsubController = controller.subscribe(() => onControllerUpdate());
  const unsubBus = bus.onMessage((m: BusMessage) => {
    if (m.kind === 'hello' || m.kind === 'overlay-status') {
      lastOverlaySeenAt = Date.now();
    }
  });
  // The chip is repainted on this poll as well as in render(), because
  // neither of the two things that can flip it to UNKNOWN — the socket
  // dropping, the socket coming back — produces a controller notification:
  // the heartbeat broadcasts without notifying, so a render()-only chip would
  // sit on a stale SHOWING for the rest of the session. Both updates are
  // surgical, in-place mutations for the same reason the banner one is (see
  // the module doc comment): a timer must never trigger a full rebuild and
  // steal focus out of jump-input.
  const bannerPoll = setInterval(() => {
    // Task 2.12: the Connect card's state line is a WALL-CLOCK verdict
    // (connecting vs. unreachable — see CONNECT_GRACE_MS) with no event to
    // hang off of, exactly like the overlay-silence banner below it, so it
    // needs this same tick to stay current. Unlike that banner, though, the
    // card is rendered through the ordinary full render() pipeline (reusing
    // its capture/restore focus mechanism, per the controller clarification)
    // rather than a surgical in-place update — safe here specifically
    // because the card only ever shows while session === null, so there is
    // no live-root state for a full rebuild to disturb.
    const showingConnectCard =
      controller.getState().session === null && !isConnected() && connectCardEnabled && !connectCardDismissed;
    if (showingConnectCard) {
      render();
    } else {
      updateOverlayBanner();
      updateStatusBar();
    }
  }, BANNER_POLL_MS);
  document.addEventListener('keydown', onKeydown);
  // Instant feedback on the two lifecycle events the client actually emits
  // (see obsws-client.ts — 'connecting' has none of its own, which is why
  // the poll above exists at all) rather than waiting out up to one full
  // BANNER_POLL_MS tick to notice.
  // Task 3.2 — the tracker's own subscription is a SEPARATE trigger from the
  // 1s bannerPoll below: relay/ws facts can change at any moment (a bus
  // heartbeat, an Input*StateChanged event, a GetSourceActive poll landing),
  // and reusing the same surgical, focus-safe updateStatusBar() path here
  // means the chip reflects a change immediately rather than waiting out up
  // to one full BANNER_POLL_MS tick.
  const unsubLiveStatus = opts.liveStatus?.subscribe(() => updateStatusBar());
  const unsubIdentified = client?.on('identified', () => {
    // Ruling A item 1: every (re)identify re-seeds the shared scan, so this
    // mirror's verb is truthful from the first moment it is clickable.
    void refreshOverlayScan(client);
    render();
  });
  const unsubAuthFailed = client?.on('auth-failed', () => render());
  // Review fix (Critical 1) — the other half of cross-view disabling: when
  // Diagnostics' own add-overlay button is the one clicked, THIS surgical
  // update (not a full render(), and thus no focus-preservation churn for a
  // plain button) keeps live-add-overlay's `disabled` attribute current
  // too, whenever it happens to be on screen. A no-op the rest of the time
  // (querySelector finds nothing while live-empty isn't showing).
  const unsubAddOverlayBusyLive = onAddOverlayBusyChange(() => {
    if (destroyed) return;
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="live-add-overlay"]');
    if (btn && client) btn.disabled = addOverlayButtonState(client).disabled;
  });
  // A scan completing (or being invalidated) changes the button's VERB, not
  // just its enabled-ness — that needs the real render() path, unlike the
  // busy-flag update above. Cheap: scans only run at mount, on identify, on
  // Diagnostics tab activation, and around an action.
  const unsubOverlayScanLive = onOverlayScanChange(() => {
    if (destroyed) return;
    if (container.querySelector('[data-testid="live-add-overlay"]')) render();
  });

  if (client) void refreshOverlayScan(client);
  render();

  return {
    refresh(): void {
      render();
    },
    destroy(): void {
      destroyed = true;
      unsubController();
      unsubBus();
      unsubLiveStatus?.();
      unsubIdentified?.();
      unsubAuthFailed?.();
      unsubAddOverlayBusyLive();
      unsubOverlayScanLive();
      clearInterval(bannerPoll);
      document.removeEventListener('keydown', onKeydown);
      // Review fix (Important 2), mirrors mountDiagnosticsView's own
      // documented rationale: a settings-save reconnect mounts a fresh
      // LiveViewHandle into this SAME container right after this call —
      // the `destroyed` flag above is what actually stops a stale
      // continuation from repainting over it (render() itself no-ops once
      // set), but clearing here too means nothing of this mount's DOM is
      // even left to look at during the brief gap before the new mount's
      // own first render().
      container.innerHTML = '';
    },
  };
}
