import '../styles/fonts.css';
import '../styles/dock-fonts.css';

/**
 * Task 2.5/2.6/2.8: real dock shell. Boots the full stack (ObsWsClient ->
 * DockStorage -> Bus -> AutoTimer -> Scheduler -> SessionController), owns
 * the four-tab shell (Presets/Setup/Live/Diagnostics, all real views as of
 * Task 2.8), the first-run "not connected" banner (which deep-links to the
 * Diagnostics tab, where Task 2.5's minimal always-visible settings row now
 * lives as the real Settings section — see diagnostics.ts), and — after
 * `init()` restores a session — restoring that session's presentation: the
 * persisted `lc.presentation.v1` record when there is one, otherwise
 * re-deriving style/template from its preset (see the `adoptPresentation`
 * calls in `boot()`).
 */
import { ObsWsClient, awaitIdentified, EventSub } from '../protocol/obsws-client.js';
import { Bus } from '../protocol/bus.js';
import { DockStorage, type DockSettings } from '../protocol/persistence.js';
import { AutoTimer } from './timer.js';
import { SessionController, type Scheduler } from './controller.js';
import { mountLiveView, type LiveViewHandle } from './views/live.js';
import { createOnAirConfirm, type OnAirConfirm } from './on-air-confirm.js';
import { mountSetupView, type SetupViewHandle } from './views/setup.js';
import { mountPresetsView, type PresetsViewHandle } from './views/presets.js';
import {
  mountDiagnosticsView,
  type DiagnosticsViewHandle,
  overlaySourceNames,
  getOverlayScan,
  onOverlayScanChange,
  onAddOverlayBusyChange,
} from './diagnostics.js';
import { LiveStatusTracker, liveSafetyArmed } from './live-status.js';
import type { SessionConfig } from '../engine/counter.js';
import type { StyleConfig, AnimationConfig, Preset } from '../engine/types.js';
import { DEFAULT_STYLE } from '../shared/default-style.js';
import { CONNECTION_GRACE_MS } from './connection-grace.js';
import { installClipboardKeyboardHandler } from './clipboard-keys.js';
import { installHotkeyBridge } from './hotkey-bridge.js';
import { resolveInstallerConfig, panelSettings } from './installer-config.js';
import { detectPlatform, plusHint } from './key-hint.js';
import { startPresetSession } from './start-preset.js';
import type { BridgeKeyBinding } from '../shared/bridge-contract.js';
import { mountFirstRun, type FirstRunHandle } from './views/first-run.js';
import {
  readFirstRunState,
  saveFirstRunState,
  shouldOfferFirstRun,
  hasCountHistory,
  LAST_PRESET_KEY,
} from './first-run.js';

// Task 3.2 — General | Inputs | Ui | InputActiveStateChanged |
// InputShowStateChanged (394249); T8 part 6 adds Scenes and SceneItems
// (394381) so the Status tab's overlay rows refresh when the program scene,
// the overlay's eye or its scene items change (T6 Q3). `Ui` is needed for StudioModeStateChanged
// (the LIVE-status tracker's passive studioMode signal); the two
// Input*StateChanged bits are the ws layer's own push events. Composed from
// EventSub's named bits (src/protocol/obsws-client.ts), not a magic number,
// so a future addition/removal of a subscribed event category is visible at
// the call site instead of silently baked into an opaque integer.
const EVENT_SUBSCRIPTIONS =
  EventSub.General |
  EventSub.Scenes |
  EventSub.Inputs |
  EventSub.SceneItems |
  EventSub.Ui |
  EventSub.InputActiveStateChanged |
  EventSub.InputShowStateChanged;
// Task 3.2 — how often main.ts re-derives the mapped overlay input names
// (diagnostics.ts's overlaySourceNames()) and hands them to the tracker, on
// top of the identify-triggered refresh below. Overridable via
// `?livePollMs=`/`?liveFreshnessMs=` (see those params below) only insofar
// as those seams also shrink the TRACKER's own poll/freshness windows for
// Playwright — this names-refresh interval itself is not test-seamed since
// no mandatory test depends on shrinking it specifically (the identify-time
// refresh already covers every Playwright scenario this task needs).
const OVERLAY_NAMES_POLL_MS = 30_000;
// Fix round 1 (Task 2.5 review): banner-ws is a continuous "not connected"
// monitor, not a one-shot first-run check — a connection that drops well
// after boot (server restarted, network hiccup) must surface it too, not
// just a first-run empty-password grace period. Threshold now shared with
// live.ts's Connect card via connection-grace.ts (review fold-in, Minor: was
// two hand-synced 3000s).
const WS_BANNER_GRACE_MS = CONNECTION_GRACE_MS;
const WS_BANNER_POLL_MS = 500;
const BANNER_WS_TEXT = 'Not connected to OBS. Check Tools → WebSocket Server Settings, then enter the password in Settings.';

// Dev-hook-only default style: `?devhook`'s startSession() shortcut still
// needs SOME StyleConfig to hand `SessionController.startSession()` (a
// required, non-nullable argument) for tests that start a session without
// driving the real Setup form — the real form (Task 2.6) builds its own
// StyleConfig from the operator's chosen fields instead of this constant.
// Now the SHARED DEFAULT_STYLE (src/shared/default-style.ts) rather than a
// third private copy of the same twelve fields — see that module.
const DEV_DEFAULT_STYLE: StyleConfig = DEFAULT_STYLE;

// How long boot() waits for the ws client to identify before giving up and
// restoring from localStorage alone. Long enough for a healthy local
// obs-websocket handshake (single-digit ms in practice) so the persistent-
// data mirror is actually reachable on the one boot that needs it — a
// localStorage-less recovery (live-safety:F2) — and short enough that an
// OBS-down boot still puts the operator's session on screen promptly.
const IDENTIFY_WAIT_MS = 2500;

// How long the dock waits after an overlay's 'hello' before re-sending the
// current state. One overlay says hello twice (on load, then again once its
// own websocket identifies) and several can reload together, so a short
// debounce answers them all with one broadcast.
const HELLO_REBROADCAST_DEBOUNCE_MS = 250;

class RealScheduler implements Scheduler {
  schedule(ms: number, fn: () => void): unknown {
    return setTimeout(fn, ms);
  }
  cancel(h: unknown): void {
    clearTimeout(h as ReturnType<typeof setTimeout>);
  }
}

interface Shell {
  appShell: HTMLElement;
  firstRunPane: HTMLElement;
  bannerWs: HTMLElement;
  tabButtons: { presets: HTMLButtonElement; setup: HTMLButtonElement; live: HTMLButtonElement; diagnostics: HTMLButtonElement };
  panes: { presets: HTMLElement; setup: HTMLElement; live: HTMLElement; diagnostics: HTMLElement };
}

function requireEl<T extends HTMLElement>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`dock shell: missing required element ${selector}`);
  return found;
}

function queryShell(): Shell {
  return {
    appShell: requireEl('[data-testid="app-shell"]'),
    firstRunPane: requireEl('[data-testid="pane-first-run"]'),
    bannerWs: requireEl('[data-testid="banner-ws"]'),
    tabButtons: {
      presets: requireEl<HTMLButtonElement>('[data-testid="tab-presets"]'),
      setup: requireEl<HTMLButtonElement>('[data-testid="tab-setup"]'),
      live: requireEl<HTMLButtonElement>('[data-testid="tab-live"]'),
      diagnostics: requireEl<HTMLButtonElement>('[data-testid="tab-diagnostics"]'),
    },
    panes: {
      presets: requireEl('[data-testid="pane-presets"]'),
      setup: requireEl('[data-testid="pane-setup"]'),
      live: requireEl('[data-testid="pane-live"]'),
      diagnostics: requireEl('[data-testid="pane-diagnostics"]'),
    },
  };
}

type TabName = 'presets' | 'setup' | 'live' | 'diagnostics';

interface TabController {
  activate(tab: TabName): void;
}

// Returns an `activate()` any caller can use to switch tabs programmatically
// (Task 2.6: Setup's "Start session" and Presets' "Load"/"Start" need this to
// jump the operator to Live or Setup after acting) — not just the tab click
// handlers wired below. `onActivate` fires on every activation (including the
// initial one), letting main.ts refresh the Presets view's list whenever that
// tab becomes visible, without Presets needing a live subscription to Setup.
function wireTabs(shell: Shell, onActivate?: (tab: TabName) => void): TabController {
  const tabs: Array<{ name: TabName; btn: HTMLButtonElement; pane: HTMLElement }> = [
    { name: 'presets', btn: shell.tabButtons.presets, pane: shell.panes.presets },
    { name: 'setup', btn: shell.tabButtons.setup, pane: shell.panes.setup },
    { name: 'live', btn: shell.tabButtons.live, pane: shell.panes.live },
    { name: 'diagnostics', btn: shell.tabButtons.diagnostics, pane: shell.panes.diagnostics },
  ];
  function activate(name: TabName): void {
    for (const t of tabs) {
      const isActive = t.name === name;
      t.btn.classList.toggle('active', isActive);
      t.pane.hidden = !isActive;
    }
    onActivate?.(name);
  }
  for (const t of tabs) {
    t.btn.addEventListener('click', () => activate(t.name));
  }
  activate('live'); // Live is default-active.
  return { activate };
}

// Task 2.15 — keeps `--tab-bar-height` (consumed by dock.html's
// `.setup-preview-section` sticky offset, so the preview sticks directly
// below the tabs without overlapping them) in sync with the tab bar's ACTUAL
// rendered height. A hardcoded guess isn't safe here: at the dock's narrow
// widths a tab's label can wrap onto two lines (Diagnostics is the long
// one), growing the bar past any single fixed value. ResizeObserver catches
// that (and any other layout change — font swap, viewport resize) rather
// than measuring once at boot and going stale.
function syncTabBarHeightVar(tabsEl: HTMLElement): void {
  const update = (): void => {
    document.documentElement.style.setProperty('--tab-bar-height', `${tabsEl.getBoundingClientRect().height}px`);
  };
  update();
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(update).observe(tabsEl);
  } else {
    // Extremely old/headless environments without ResizeObserver — a resize
    // listener is a strictly-worse-but-still-correct fallback (misses a
    // pure text-wrap change with no viewport resize), and the CSS var's own
    // fallback value covers the gap until the next resize regardless.
    window.addEventListener('resize', update);
  }
}

function main(): void {
  const root = document.getElementById('app');
  if (!root) return;

  // Task 2.19 — installed ONCE for the whole page lifetime, same discipline
  // as syncTabBarHeightVar's ResizeObserver below: boot() can re-run many
  // times per page load (every settings-save reconnect), and this listener
  // must never be re-installed on each of those or duplicate handlers would
  // stack up, each independently reacting to the same keystroke.
  installClipboardKeyboardHandler();

  const shell = queryShell();
  // presetsHandle is assigned inside boot() (below) but referenced here via
  // closure — refresh() re-pulls the preset list from storage whenever the
  // Presets tab becomes active, so edits saved from Setup (a sibling view,
  // no direct subscription between the two) show up without extra plumbing.
  let presetsHandle: PresetsViewHandle | null = null;
  // diagnosticsHandle mirrors presetsHandle's own closure pattern above: it
  // is assigned inside boot() but referenced here so tab activation can
  // force an immediate checklist + log refresh (Task 2.8 brief) instead of
  // waiting out the periodic 2s poll.
  let diagnosticsHandle: DiagnosticsViewHandle | null = null;
  // T8: which tab is showing (the connection banner hides on Live) and the
  // dot on the Status tab. `onTabActivated` is set once the banner helpers
  // below exist.
  let activeTab: TabName = 'live';
  let onTabActivated: (() => void) | null = null;
  let reloadLivePresets: (() => void) | null = null;
  const statusTab = shell.tabButtons.diagnostics;
  const statusDot = statusTab.querySelector<HTMLElement>('[data-testid="status-dot"]');
  function setStatusDot(toCheck: number): void {
    if (statusDot) statusDot.hidden = toCheck === 0;
    statusTab.setAttribute('aria-label', toCheck === 0 ? 'Status' : `Status, ${toCheck} ${toCheck === 1 ? 'thing' : 'things'} to check`);
  }
  const tabs = wireTabs(shell, (name) => {
    activeTab = name;
    onTabActivated?.();
    // T8 part 5: Setup sets scroll padding for its sticky preview and footer.
    if (name !== 'setup') {
      document.documentElement.style.scrollPaddingTop = '';
      document.documentElement.style.scrollPaddingBottom = '';
    }
    // `liveHandle` is declared further down; this runs at wiring time too.
    if (name === 'live') reloadLivePresets?.();
    else if (name === 'presets') presetsHandle?.refresh();
    else if (name === 'diagnostics') diagnosticsHandle?.refresh();
    // Task 2.18 — re-syncs Setup's reconfigure-relevant fields from the
    // active session every time the operator (re)activates this tab (the
    // "tab-activation" half of "prefill the form from it on mount/tab-
    // activation"; setup.ts's mountSetupView itself covers the "on mount"
    // half). `setupHandle` is declared further down in this function but
    // already assigned by the time any tab OTHER than the default ('live')
    // can be activated — see wireTabs()'s own doc comment.
    else if (name === 'setup') setupHandle?.refresh();
  });
  // Every tab button shares the same `.tabs` parent (see dock.html) — any of
  // them reaches it.
  const tabsEl = shell.tabButtons.presets.parentElement;
  if (tabsEl instanceof HTMLElement) syncTabBarHeightVar(tabsEl);

  // Task 2.8: banner-ws deep-links to the Diagnostics tab — a connectivity
  // problem's actionable fix (port/password, the checklist) lives there now
  // that Task 2.5's always-visible minimal settings row has been absorbed
  // into it. `banner-ws` is a plain <div> (see dock.html) rather than a real
  // <button> — kept as-is to avoid re-deriving its existing banner styling
  // from button defaults — so it needs the standard "make a div behave like
  // a button" trio for keyboard users (review fix, Minor 4): role="button",
  // a tab stop, and an Enter/Space handler alongside the click one.
  shell.bannerWs.setAttribute('role', 'button');
  shell.bannerWs.setAttribute('tabindex', '0');
  shell.bannerWs.addEventListener('click', () => tabs.activate('diagnostics'));
  shell.bannerWs.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault(); // Space must not also scroll the page.
      tabs.activate('diagnostics');
    }
  });
  shell.bannerWs.style.cursor = 'pointer';

  const params = new URLSearchParams(location.search);
  const devhook = params.has('devhook');
  // T8: which system's key words the +1 hint uses (`?platform=` is a test
  // seam), and the +1 binding the hotkey script last reported (undefined:
  // none reported yet, so the hint shows the installer default).
  const platform = detectPlatform(params.get('platform'), navigator.userAgent);
  let reportedPlusKey: BridgeKeyBinding | null | undefined = undefined;
  const portOverride = params.get('wsPort');
  // Test seam (fix round 1, Task 2.5 review): lets Playwright shrink the
  // "overlay not rendering" banner's silence threshold instead of waiting
  // out the real 10s default. Omitted/invalid -> mountLiveView keeps its own
  // default.
  const overlaySilenceMsParam = params.get('overlaySilenceMs');
  const overlaySilenceMsOverride = overlaySilenceMsParam !== null ? Number(overlaySilenceMsParam) : undefined;
  // Test seam (Task 2.8): lets Playwright shrink the Diagnostics tab's 2s
  // checklist/log poll interval — needed so a shrunk `overlaySilenceMs`
  // (above) has any chance of producing an observable "ok" window at all;
  // see diagnostics.ts's own `refreshMs` option doc comment.
  const diagRefreshMsParam = params.get('diagRefreshMs');
  const diagRefreshMsOverride = diagRefreshMsParam !== null ? Number(diagRefreshMsParam) : undefined;
  // Test seam (Task 3.1): lets Playwright shrink the hotkeys row's 90s
  // "silent since" threshold instead of waiting out the real window — same
  // reasoning as `overlaySilenceMs` above, for the hotkey bridge's own
  // staleness check (see diagnostics.ts's `hotkeyStaleMs` option doc comment).
  const hotkeyStaleMsParam = params.get('hotkeyStaleMs');
  const hotkeyStaleMsOverride = hotkeyStaleMsParam !== null ? Number(hotkeyStaleMsParam) : undefined;
  // Test seam (Task 3.2): lets Playwright shrink the LIVE-status tracker's
  // GetSourceActive re-poll interval / relay-freshness window instead of
  // waiting out the real 30s/10s defaults — same pattern as every other
  // `?xMs=` seam in this file (see live-status.ts's own `pollMs`/
  // `freshnessMs` option doc comments).
  const livePollMsParam = params.get('livePollMs');
  const livePollMsOverride = livePollMsParam !== null ? Number(livePollMsParam) : undefined;
  const liveFreshnessMsParam = params.get('liveFreshnessMs');
  const liveFreshnessMsOverride = liveFreshnessMsParam !== null ? Number(liveFreshnessMsParam) : undefined;

  // T2: the settings to boot with, once the installer's connection file
  // (live-counter-config.js, see installer-config.ts) has had its say: a new
  // revision is adopted and saved, the same revision leaves the saved
  // settings alone, a bad shape is ignored with one log line. Used at startup
  // and again after Reset everything, so a reset dock on an installed machine
  // reconnects with the installer's values instead of an empty password.
  //
  // loadSettings() only ever touches localStorage — reading it before a
  // client exists (to learn what port/password to build the client with) is
  // safe; DockStorage's client-backed mirror is only consulted by
  // loadSession()/loadPresets(), neither of which run here. A FRESH
  // DockStorage on every call, never one kept for the page's lifetime:
  // log() caches the whole event log in memory on first use, so a kept
  // instance would write the pre-reset log back the moment Reset everything
  // re-adopts the file (AC 26 says Reset clears the log).
  function loadBootSettings(): DockSettings {
    const bootStorage = new DockStorage(window.localStorage, null);
    const outcome = resolveInstallerConfig(window.LIVE_COUNTER_CONFIG, bootStorage.loadSettings());
    if (outcome.kind === 'adopted') bootStorage.saveSettings(outcome.settings);
    if (outcome.kind !== 'kept') bootStorage.log(outcome.event, outcome.detail);
    return outcome.settings;
  }

  const initialSettings = loadBootSettings();
  const initialPort = portOverride !== null ? Number(portOverride) : initialSettings.wsPort;

  let client: ObsWsClient;
  let storage: DockStorage;
  let bus: Bus;
  let controller: SessionController;
  let liveHandle: LiveViewHandle | null = null;
  reloadLivePresets = (): void => liveHandle?.reloadPresets();
  let onAirConfirm: OnAirConfirm | null = null;
  let setupHandle: SetupViewHandle | null = null;
  // presetsHandle itself is declared above (in scope for the wireTabs()
  // onActivate callback); boot() only assigns it.
  let wsBannerPoll: ReturnType<typeof setInterval> | null = null;
  let disconnectedSince: number | null = null;
  // Task 3.1 — per-boot hotkey-bridge subscription (installHotkeyBridge's own
  // teardown), and the "last time ANY valid bridge payload (including a
  // `hello` heartbeat) arrived" timestamp Diagnostics' hotkeys row reads via
  // the `bridgeSeenAt` option below. Deliberately NOT reset to null on a
  // settings-save reconnect: the Lua script keeps sending `hello` every 30s
  // regardless of the dock's OWN websocket connection lifecycle, and a
  // reconnect that lands well within that window should not make a genuinely
  // live bridge look freshly "never seen" again.
  let bridgeTeardown: (() => void) | null = null;
  let bridgeLastSeenAt: number | null = null;
  // Per-boot 'hello' listener and its pending debounce (see the wiring next
  // to the controller in boot()).
  let helloTeardown: (() => void) | null = null;
  let helloRebroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  // Task 3.2 — per-boot LIVE-status tracker (mirrors bridgeTeardown's own
  // per-boot lifecycle immediately above: constructed after `bus`, disposed
  // at the top of the NEXT boot() call before it's reassigned) and the
  // periodic "re-derive the overlay's mapped input names" poll that keeps it
  // current across an operator adding/removing/renaming a Browser Source
  // mid-session, on top of the identify-triggered refresh.
  let liveStatus: LiveStatusTracker | null = null;
  let overlayNamesPoll: ReturnType<typeof setInterval> | null = null;
  let addOverlayBusyTeardown: (() => void) | null = null;
  // Task 3.0 (carry-forward fix wave) — true for the whole span of
  // `onResetAll` (below), including the awaited `resetPersistentMirror()`
  // round trip — which can take seconds on a slow/unreachable OBS — during
  // which the OLD, not-yet-torn-down Diagnostics view (boot() only rebuilds
  // it AFTER that await resolves) is still fully interactive. Declared here,
  // outside boot(), so it survives the reconnect boot() calls at the end of
  // BOTH onSaveSettings and onResetAll themselves — a settings-save attempted
  // mid-reset used to write a fresh `lc.settings.v1` (and kick off its OWN
  // reconnect) that could land either before or after clearAllLocal()/
  // resetPersistentMirror(), racing the reset's own final boot() with no
  // guarantee which "everything cleared" the operator actually ended up with.
  let resetInFlight = false;

  // T8: the Live tab says NOT CONNECTED in its own status bar, so the
  // connection banner stays out of the way there; a storage write failure
  // still shows on every tab.
  let bannerWsKind: 'ws' | 'storage' | null = null;
  function paintBannerWs(): void {
    shell.bannerWs.hidden = bannerWsKind === null || (bannerWsKind === 'ws' && activeTab === 'live');
  }
  function showBannerWs(text: string, kind: 'ws' | 'storage' = 'ws'): void {
    shell.bannerWs.textContent = text;
    if (bannerWsKind !== 'storage') bannerWsKind = kind;
    paintBannerWs();
  }
  function hideBannerWs(): void {
    if (bannerWsKind === 'ws') bannerWsKind = null;
    paintBannerWs();
  }
  onTabActivated = paintBannerWs;

  // Reported to DockStorage's constructor: a failed localStorage write (quota
  // exceeded, disabled storage) surfaces via the same banner element used for
  // connectivity — there's only one "something's wrong, look here" banner in
  // this minimal shell — plus a console log for a diagnosable trail. Must
  // never call storage.log() here: a write failure that originated inside
  // DockStorage.log()'s own safeSet() would otherwise re-enter this callback
  // and recurse.
  function onWriteError(key: string, err: unknown): void {
    // eslint-disable-next-line no-console
    console.error(`[dock] storage write failed for "${key}"`, err);
    showBannerWs('Local storage write failed. Settings and session may not be saved. See console for details.', 'storage');
  }

  // T10: first-time setup. Mounted once for the page, outside boot(), so a
  // reconnect (Try now, a settings save) keeps the operator's answers. The
  // getters always reach the CURRENT boot's client and storage.
  let currentPort = initialPort;
  // Offered by itself at most once per page load, and again after Reset
  // everything (which clears its flag with every lc.* key).
  let firstRunOffered = false;
  // Test seam: the UI specs that are not about setup turn the automatic
  // offer off (tests/helpers/first-run-off.ts), since nearly every one of
  // them starts as a first connect with no presets.
  const firstRunAutoOff = (window as unknown as { __LC_TEST_FIRST_RUN_OFF?: boolean }).__LC_TEST_FIRST_RUN_OFF === true;
  function setFirstRunOpen(isOpen: boolean): void {
    shell.appShell.classList.toggle('first-run-open', isOpen);
  }
  const firstRun: FirstRunHandle = mountFirstRun(shell.firstRunPane, {
    client: () => client,
    storage: () => storage,
    port: () => currentPort,
    plusKeyHint: () => plusHint(reportedPlusKey, platform),
    canvasSize: () => {
      const scan = client === undefined ? null : getOverlayScan(client);
      return scan === null || scan.status === 'unknown' ? null : { width: scan.baseWidth, height: scan.baseHeight };
    },
    onSkip: () => {
      saveFirstRunState(window.localStorage, 'skipped');
      storage.log('first-run', 'skipped');
      closeFirstRun();
    },
    onDone: (saved) => {
      saveFirstRunState(window.localStorage, 'done');
      if (saved !== null) {
        try {
          window.localStorage.setItem(LAST_PRESET_KEY, JSON.stringify(saved.id));
        } catch {
          // Only costs the LAST USED label.
        }
      }
      storage.log('first-run', saved !== null ? `saved preset "${saved.title}"` : 'done without saving');
      closeFirstRun();
    },
  });
  function openFirstRun(): void {
    setFirstRunOpen(true);
    firstRun.open();
  }
  function closeFirstRun(): void {
    firstRun.close();
    setFirstRunOpen(false);
    tabs.activate('live');
  }

  function boot(wsPort: number, wsPassword: string, bootOpts: { justReset?: boolean } = {}): void {
    currentPort = wsPort;
    if (bootOpts.justReset) firstRunOffered = false;
    if (liveHandle) {
      liveHandle.destroy();
      liveHandle = null;
    }
    if (setupHandle) {
      setupHandle.destroy();
      setupHandle = null;
    }
    if (presetsHandle) {
      presetsHandle.destroy();
      presetsHandle = null;
    }
    if (diagnosticsHandle) {
      diagnosticsHandle.destroy();
      diagnosticsHandle = null;
    }
    if (wsBannerPoll !== null) {
      clearInterval(wsBannerPoll);
      wsBannerPoll = null;
    }
    if (overlayNamesPoll !== null) {
      clearInterval(overlayNamesPoll);
      overlayNamesPoll = null;
    }

    // Task 3.1 — the bridge subscribes to THIS boot's `client.onEvent` and
    // dispatches through THIS boot's `controller`; both are about to be
    // torn down/replaced below, so the subscription must go first (same
    // reasoning as controller.dispose()/bus.destroy()/client.close() just
    // beneath it).
    if (bridgeTeardown) {
      bridgeTeardown();
      bridgeTeardown = null;
    }
    // Task 3.2 — same reasoning: the tracker subscribes THIS boot's
    // `client`/`bus`, both about to be torn down/replaced below.
    if (liveStatus) {
      liveStatus.dispose();
      liveStatus = null;
    }
    // Same again: the hello listener sits on THIS boot's bus, and a pending
    // debounce would call THIS boot's controller.
    if (helloTeardown) {
      helloTeardown();
      helloTeardown = null;
    }
    if (helloRebroadcastTimer !== null) {
      clearTimeout(helloRebroadcastTimer);
      helloRebroadcastTimer = null;
    }

    // Fix round 1 (Task 2.5 review, Critical 1): tear down the PREVIOUS
    // stack, if any, before building a new one. `controller`/`client` are
    // `undefined` at runtime on the very first call (neither has been
    // assigned yet), so both checks are false then and there is nothing to
    // tear down. On a settings-save reconnect, though, this is essential:
    // without it the OLD SessionController's heartbeat — and any
    // still-running AutoTimer — kept firing forever against the OLD
    // storage/bus this function is about to replace, racing the NEW
    // controller as an undetectable "zombie" second writer.
    if (controller) controller.dispose();
    // Task 2.13: the Bus now owns real, longer-lived listeners of its own
    // (LocalBusTransport's BroadcastChannel/'storage' subscriptions, on top
    // of the ws client's onEvent) — torn down here for the same reason
    // `controller`/`client` are: without it, every settings-save reconnect
    // would leave the OLD Bus's transports subscribed forever.
    if (bus) bus.destroy();
    if (client) client.close();

    client = new ObsWsClient({
      url: `ws://127.0.0.1:${wsPort}`,
      password: wsPassword,
      eventSubscriptions: EVENT_SUBSCRIPTIONS,
    });
    storage = new DockStorage(window.localStorage, client, onWriteError);
    bus = new Bus(client, 'dock');
    firstRun.clientChanged();

    // Task 3.2 — constructed right after Bus, before any view mounts (this
    // task's brief: the Live view's chip needs a real tracker instance at
    // its very first render, not one wired in after the fact).
    liveStatus = new LiveStatusTracker({
      client,
      bus,
      ...(livePollMsOverride !== undefined ? { pollMs: livePollMsOverride } : {}),
      ...(liveFreshnessMsOverride !== undefined ? { freshnessMs: liveFreshnessMsOverride } : {}),
    });
    // Captured immediately (same pattern as `bootedClient` further down):
    // the outer `liveStatus` binding is reassigned by a later settings-save
    // reconnect, and every closure below (the identify listener, the names
    // poll, mountLiveView's own options) must always act against THIS boot's
    // instance regardless of what happens to the outer variable later.
    const bootedLiveStatus = liveStatus;
    // Feeds the tracker's mapped overlay input names from the SAME URL-match
    // scan diagnostics.ts's add-overlay flow uses — on every (re)identify
    // (truthful from the first moment the chip can know anything) and every
    // OVERLAY_NAMES_POLL_MS thereafter (an operator adding/renaming/removing
    // the Browser Source mid-session), skipped entirely while unidentified
    // since nothing could resolve then anyway.
    // Gate fix wave (M-1) — `overlaySourceNames` now returns `null` on a
    // transient request failure, distinct from a genuine `[]` ("really no
    // matching source"). `null` is skipped entirely here: the tracker keeps
    // whatever names it already knew rather than having them wiped for up to
    // this poll's own interval by a one-off dropped request.
    client.on('identified', () => {
      void overlaySourceNames(client).then((names) => {
        if (names !== null) bootedLiveStatus.setSourceNames(names);
      });
    });
    overlayNamesPoll = setInterval(() => {
      if (client.state !== 'identified') return;
      void overlaySourceNames(client).then((names) => {
        if (names !== null) bootedLiveStatus.setSourceNames(names);
      });
    }, OVERLAY_NAMES_POLL_MS);
    // T10: right after any add or fix (first-time setup's "Add to <scene>"
    // or Status's button) the tracker learns the overlay's name at once, not
    // at the next poll, so a Start straight afterwards still asks first when
    // viewers can see it.
    addOverlayBusyTeardown?.();
    const namesClient = client;
    addOverlayBusyTeardown = onAddOverlayBusyChange((busy) => {
      if (busy || namesClient.state !== 'identified') return;
      void overlaySourceNames(namesClient).then((names) => {
        if (names !== null) bootedLiveStatus.setSourceNames(names);
      });
    });

    const timer = new AutoTimer(() => performance.now());
    const scheduler = new RealScheduler();
    controller = new SessionController({ storage, bus, timer, scheduler });

    // An overlay says 'hello' when it loads or reloads (OBS Refresh,
    // Diagnostics' Fix) and draws nothing until state arrives, which used to
    // mean waiting for the next 2s heartbeat. Answer the hello with the
    // current state instead. Only 'hello': the 2s 'overlay-status' ping from
    // every overlay would otherwise double the broadcast rate for nothing.
    const helloController = controller;
    helloTeardown = bus.onMessage((m) => {
      if (m.kind !== 'hello') return;
      if (helloRebroadcastTimer !== null) clearTimeout(helloRebroadcastTimer);
      helloRebroadcastTimer = setTimeout(() => {
        helloRebroadcastTimer = null;
        helloController.rebroadcast();
      }, HELLO_REBROADCAST_DEBOUNCE_MS);
    });

    // Task 3.1 — installed fresh against THIS boot's client/controller (per-
    // boot, per installHotkeyBridge's own contract); torn down at the top of
    // this same function on the next boot() call, above.
    bridgeTeardown = installHotkeyBridge({
      client,
      getSession: () => controller.getState().session,
      // Task 3.3 (AC 14) — PRD ruling: a bridge/hotkey Show NEVER opens the
      // live-safety confirm (installHotkeyBridge dispatches straight through
      // this closure, never through live.ts, so there is no modal to
      // structurally intercept it with) — but it still leaves an audit trail.
      // hotkey-bridge.ts's own 'showHide' handler has already decided
      // showOverlay vs. hideOverlay by the time it calls this (from the
      // CURRENT session's overlayVisible) — checking the command's own type
      // is exactly "the button would SHOW", the same condition live.ts's own
      // guard applies, with Hide correctly left alone. `bootedLiveStatus` is
      // THIS boot's tracker (captured just above), not the outer `liveStatus`
      // binding a later reconnect reassigns.
      dispatch: (cmd) => {
        if (cmd.type === 'showOverlay' && liveSafetyArmed(bootedLiveStatus.snapshot())) {
          storage.log('bridge-show-while-live');
        }
        return controller.dispatch(cmd);
      },
      log: (event, detail) => storage.log(event, detail),
      onBridgeSeen: (payload) => {
        bridgeLastSeenAt = Date.now();
        // T8: the script's hello names the key bound to +1.
        if (payload.keys !== undefined) {
          const next = payload.keys.inc;
          if (JSON.stringify(next) !== JSON.stringify(reportedPlusKey)) {
            reportedPlusKey = next;
            liveHandle?.refresh();
          }
        }
      },
    });

    hideBannerWs();
    disconnectedSince = null;
    // Instant feedback on (re)connect — the poll below would also catch this
    // within WS_BANNER_POLL_MS, but there's no reason to wait for it.
    client.on('identified', () => {
      disconnectedSince = null;
      hideBannerWs();
    });

    // Continuous connectivity monitor (fix round 1): covers both the
    // original first-run case (empty password, never connected) and a
    // connection that drops well after boot (server restarted, network
    // hiccup, wrong password entered later) — anything that leaves the
    // client not-identified for WS_BANNER_GRACE_MS shows the banner, and it
    // clears the instant identified fires again.
    wsBannerPoll = setInterval(() => {
      if (client.state === 'identified') {
        disconnectedSince = null;
        return;
      }
      if (disconnectedSince === null) disconnectedSince = Date.now();
      if (Date.now() - disconnectedSince >= WS_BANNER_GRACE_MS) {
        showBannerWs(BANNER_WS_TEXT);
      }
    }, WS_BANNER_POLL_MS);

    // Task 2.12 (controller clarification: "one implementation, two entry
    // points") — the Connect card's Connect button and the Diagnostics
    // settings form's Save button persist + reboot through this EXACT SAME
    // callback, not two copies of the same reconnect logic. Captures THIS
    // boot()'s `storage` (the outer binding is reassigned by a later
    // reconnect, and both callers are torn down and remounted by that same
    // boot() call anyway).
    const storageForSave = storage;
    // Task 3.0 (carry-forward fix wave) — returns a refusal NOTE (never
    // thrown, never surfaced any other way) instead of saving, whenever a
    // reset is in flight; `null` on the normal, accepted path. Only
    // Diagnostics' own Settings form actually reads the return value and
    // shows it (see diagnostics.ts's `settings-save` handler) — Live's
    // Connect card (the other of this "one implementation, two entry
    // points" callback's two callers) ignores it, same as it always ignored
    // this function's `void` return before.
    const onSaveSettings = (port: number, password: string): string | null => {
      if (resetInFlight) return 'Reset in progress. Try again in a moment.';
      // T2: panelSettings keeps the installer revision already applied, so
      // a password typed here is not overwritten on the next launch.
      storageForSave.saveSettings(panelSettings(port, password, storageForSave.loadSettings()));
      boot(port, password);
      return null;
    };
    // Task 2.14, hardened per fix-wave review (Important 1) — captures THIS
    // boot()'s controller/storage the same way `storageForSave` does above,
    // for the same reason: the outer bindings get reassigned by a LATER
    // reconnect, and this callback must always act against the instances it
    // was actually built to tear down.
    const controllerForReset = controller;
    const storageForReset = storage;
    const onResetAll = async (): Promise<void> => {
      // Task 3.0 (carry-forward fix wave) — set BEFORE anything else runs,
      // cleared in `finally` regardless of how this settles (resetPersistent
      // Mirror() never rejects, but this is cheap insurance against ever
      // leaving a future settings-save permanently refused). See
      // `resetInFlight`'s own doc comment (declared outside boot()) for why a
      // guard is needed here at all.
      resetInFlight = true;
      try {
        // Stop the OLD controller/timer/heartbeat FIRST — before touching
        // storage at all. dispose() is idempotent (this same instance gets
        // dispose()'d again, harmlessly, by boot()'s own teardown block below
        // once it runs) and, per its own contract, makes dispatch() a
        // PERMANENT no-op from this line on. Without this ordering, an
        // automatic session's still-running AutoTimer could dispatch a 'tick'
        // in the window this function awaits below (which can be SECONDS
        // wide — resetPersistentMirror() waits on a real websocket round
        // trip) — that tick calls storage.saveSession() (and mirrorSet()),
        // writing a fresh session right back after clearAllLocal() below had
        // already removed it. The operator would be told "everything
        // cleared" and then find a resurrected session on the next boot.
        controllerForReset.dispose();

        // Local half — routes through the injected storage seam (never a
        // bare `window.localStorage` reach); failures are caught and reported
        // via the existing onWriteError -> banner-ws path, never thrown here.
        storageForReset.clearAllLocal();

        // Mirror half — still needs the CURRENT (not yet closed) client
        // connection, so this runs before boot()'s own teardown below closes
        // it. Awaited: a still-in-flight clear could otherwise lose a race
        // against the fresh boot's own GetPersistentData read.
        await storageForReset.resetPersistentMirror();

        // `loadBootSettings()` now finds nothing on disk (just
        // cleared above) and returns its own built-in defaults — the same
        // path a genuinely fresh install takes (T2: plus the installer's
        // connection file, when there is one). Never `location.reload()`
        // (brief): Playwright cannot drive a real page navigation from
        // inside the page that is reloading, and a reload would also discard
        // the one-time `justReset` flag below.
        const freshSettings = loadBootSettings();
        boot(freshSettings.wsPort, freshSettings.wsPassword, { justReset: true });
      } finally {
        resetInFlight = false;
      }
    };
    const connectSettings = { wsPort, wsPassword, schemaVersion: 1 as const };

    // exactOptionalPropertyTypes forbids `{ overlaySilenceMs: undefined }` —
    // build the options object conditionally so the key is omitted entirely
    // when there's no override, letting mountLiveView fall back to its own
    // default.
    const bootedClient = client;
    // T8 part 4: the panel's one live-safety confirm, for THIS boot's tracker.
    onAirConfirm?.close();
    const onAir = createOnAirConfirm({ snapshot: () => bootedLiveStatus.snapshot(), host: requireEl('[data-testid="app-shell"]') });
    onAirConfirm = onAir;
    const liveOpts = {
      ...(overlaySilenceMsOverride !== undefined ? { overlaySilenceMs: overlaySilenceMsOverride } : {}),
      // Captures THIS boot()'s client (the outer `client` binding is
      // reassigned by a later settings-save reconnect, and this view is torn
      // down and remounted by that same call anyway).
      isConnected: (): boolean => bootedClient.state === 'identified',
      client: bootedClient,
      initialSettings: connectSettings,
      onSaveSettings,
      liveStatus: bootedLiveStatus,
      // T8: the Live tab's key hint, before-a-count presets and links.
      plusKeyHint: (): string | null => plusHint(reportedPlusKey, platform),
      openStatus: (): void => tabs.activate('diagnostics'),
      openSetup: (): void => tabs.activate('setup'),
      loadPresets: async () => (await storage.loadPresets()).value ?? [],
      startPreset: (preset: Preset): void => startPresetSession(controller, preset),
    };
    liveHandle = mountLiveView(shell.panes.live, controller, bus, { ...liveOpts, onAir });

    setupHandle = mountSetupView(shell.panes.setup, {
      controller,
      onAir,
      storage,
      onSessionStarted: () => tabs.activate('live'),
      // OVERLAY-2: the canvas size Diagnostics' overlay scan already reads,
      // for the preview's "cut off on air" note.
      canvasSize: () => {
        const scan = getOverlayScan(bootedClient);
        return scan === null || scan.status === 'unknown' ? null : { width: scan.baseWidth, height: scan.baseHeight };
      },
      onCanvasSizeChange: onOverlayScanChange,
    });
    presetsHandle = mountPresetsView(shell.panes.presets, {
      controller,
      onAir,
      storage,
      onLoadPreset: (preset) => {
        setupHandle?.loadPreset(preset);
        tabs.activate('setup');
      },
      onSessionStarted: () => tabs.activate('live'),
      platform,
      onNewPreset: () => {
        // Show Setup first: a hidden pane cannot take focus.
        tabs.activate('setup');
        setupHandle?.newPreset();
      },
    });

    // exactOptionalPropertyTypes forbids `{ overlaySilenceMs: undefined }` —
    // same pattern as `liveOpts` above; the SAME `overlaySilenceMs` override
    // (if any) shrinks both banners' silence thresholds so Playwright specs
    // don't need to wait out either real 10s default.
    const diagnosticsOpts = {
      ...(overlaySilenceMsOverride !== undefined ? { overlaySilenceMs: overlaySilenceMsOverride } : {}),
      ...(diagRefreshMsOverride !== undefined ? { refreshMs: diagRefreshMsOverride } : {}),
      ...(hotkeyStaleMsOverride !== undefined ? { hotkeyStaleMs: hotkeyStaleMsOverride } : {}),
      ...(bootOpts.justReset ? { justReset: true } : {}),
    };
    diagnosticsHandle = mountDiagnosticsView(shell.panes.diagnostics, {
      client,
      bus,
      storage,
      initialSettings: connectSettings,
      onSaveSettings,
      onResetAll,
      // Task 3.1 — reads THIS boot's `bridgeLastSeenAt` closure on every poll
      // tick; deliberately a live getter, not a snapshotted value, so the
      // row's "seen ≤/> 90s ago" check is always evaluated against the
      // CURRENT time when Diagnostics reads it, not whatever it was at mount.
      bridgeSeenAt: () => bridgeLastSeenAt,
      // T8: the dot on the Status tab while Status has something to check.
      onChecksChange: (toCheck) => setStatusDot(toCheck),
      keyHint: (): string | null => plusHint(reportedPlusKey, platform),
      onAir,
      // T10: Status's "Run first-time setup again".
      onRunFirstRun: openFirstRun,
      ...diagnosticsOpts,
    });

    // Local snapshots of THIS boot() call's controller/storage: the outer
    // `controller`/`storage` bindings are reassigned by a later boot() call
    // (settings-save reconnect) — without capturing them here, a slow
    // loadPresets() round-trip below could resolve after such a reconnect
    // and call adoptPresentation() on the wrong (newer) controller instance.
    // adoptPresentation() itself also no-ops once dispose()'d, so this is
    // belt-and-suspenders, not the only guard.
    const bootedController = controller;
    const bootedStorage = storage;
    // Task 2.6 — closes the Task 2.4 style/template recovery gap: init()
    // restores the SESSION from storage on its own, but style/template are
    // controller-instance-only state with no storage key of their own (see
    // controller.ts's class-level comment). Once init() resolves, if the
    // restored session carries a presetId, look that preset up and hand its
    // style/template to adoptPresentation() so the broadcast (and the
    // overlay) picks it up. No presetId (an ad hoc session) or a since-
    // deleted preset both correctly fall through to doing nothing — the
    // session stays number-only, per the brief.
    // Phase 2 final-review fix (live-safety:F2 / code-quality:P2-Q-01): the
    // mirror was write-only because init()'s GetPersistentData fired while
    // the client was still 'connecting' (indeed, before `connect()` had even
    // constructed a socket) and ObsWsClient.request() rejects synchronously
    // in that state. Handing init() a bounded identify wait makes the mirror
    // read reach the wire on a healthy boot — and, because the wait resolves
    // `false` on timeout rather than hanging, still restores from
    // localStorage promptly when OBS is down. Created BEFORE connect() below
    // so the 'identified' listener can never miss the event.
    const identified = awaitIdentified(client, IDENTIFY_WAIT_MS);
    const initDone = bootedController.init({ identified });
    // T10: the first time the panel connects to OBS with no presets saved and
    // no count ever started (and setup not skipped or finished before), open
    // first-time setup. Checked once the restore has finished, so a session
    // restored from OBS's own copy counts.
    const offerClient = client;
    const offerOnce = (): void => {
      if (firstRunOffered || firstRunAutoOff || firstRun.isOpen()) return;
      firstRunOffered = true;
      void initDone
        .then(async () => {
          if (offerClient !== client || offerClient.state !== 'identified') {
            firstRunOffered = false;
            return;
          }
          const presets = (await bootedStorage.loadPresets()).value ?? [];
          const offer = shouldOfferFirstRun({
            state: readFirstRunState(window.localStorage),
            presetCount: presets.length,
            hasSession: bootedController.getState().session !== null,
            hasCountHistory: hasCountHistory(window.localStorage),
          });
          if (offer && offerClient === client && !firstRun.isOpen()) openFirstRun();
        })
        .catch(() => {
          // Setup is a convenience: never let it break the panel.
        });
    };
    client.on('identified', offerOnce);
    void initDone
      .then(async () => {
        const session = bootedController.getState().session;
        if (session === null) return;
        // Final gate wave, ruling C — a STORED presentation (written by
        // startSession/adoptPresentation, see controller.ts's
        // setPresentation) wins over re-deriving from the preset: it is what
        // was actually on air when the dock last ran, including any look the
        // operator applied mid-service with "Update session". The preset
        // lookup below stays exactly as it was, as the fallback for a lineage
        // with no stored record (a dock upgraded mid-session, a
        // localStorage-less recovery from the obs-websocket mirror, or a
        // record that failed validation).
        const stored = bootedStorage.loadPresentation();
        if (stored) {
          bootedController.adoptPresentation(stored.style, stored.template, stored.animation);
          return;
        }
        if (session.presetId === null) return;
        const outcome = await bootedStorage.loadPresets();
        const preset = (outcome.value ?? []).find((p) => p.id === session.presetId);
        if (preset) bootedController.adoptPresentation(preset.style, preset.template, preset.animation);
      })
      .catch(() => {
        // Best-effort re-derivation only: init() and loadPresets() are both
        // designed to never throw, but a session that never gets its
        // style/template re-derived is still fully usable (number-only) —
        // this must never become an unhandled rejection or block boot().
      });
    client.connect();

    if (devhook) {
      // Test seam (kept from Task 2.5): lets Playwright start a session
      // without driving the real Setup form — still used throughout
      // tests/ui/live.spec.ts, wherever going through the full form would
      // just add noise to a test that isn't about the form itself. Task 2.6
      // landed the real flow (mountSetupView/mountPresetsView above); this
      // hook is a deliberately-retained shortcut, not a stub.
      (window as unknown as { __lc: unknown }).__lc = {
        controller,
        startSession: (
          cfg: SessionConfig,
          style?: StyleConfig,
          template?: string | null,
          animation?: AnimationConfig | null,
        ) => controller.startSession(cfg, style ?? DEV_DEFAULT_STYLE, template ?? null, animation ?? null),
      };
    }
  }

  boot(initialPort, initialSettings.wsPassword);
}

main();
