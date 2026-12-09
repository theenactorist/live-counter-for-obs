# Product Requirements Document: Live Counter for OBS

**Status:** v1.3 (2026-12-09): first-time setup amendment. v1.2 (2026-10-24): one-action install amendment. v1.1: Phase 0 feasibility gate **passed** 2026-08-01 (see `docs/phase0-results.md`); architecture confirmed
**Supersedes:** v1.0 (`~/Downloads/obs-live-counter-prd.md`)
**Platforms:** Windows and macOS (OBS 31 to 33; developed against OBS 32.1.2; the installer hooks were checked on OBS 32.2.2 and 33.0.0)
**Deployment context:** Private use — the owner's church livestream. Not a public release.
**Changelog from v1.0:** architecture changed from local-server-plus-helper-app to everything-inside-OBS; audience narrowed to private use (drops installers, code signing, public-release gates); all findings from the 2026-08-01 PRD review folded in (see `prd-review-2026-08-01.md`); "Codex" references removed — the implementer is the Claude Code agent.
**Changelog from v1.2 (2026-12-09):** first-time setup in the panel (§7.1b): the first time the panel connects to OBS with nothing saved, four short steps pick the words, look, motion and scene, add the counter to that scene and save a preset, without putting anything on air; the panel works at any width OBS gives it (§9); ACs 40 to 46 added.
**Changelog from v1.1 (2026-10-24):** a script installer is now in scope (one pasted command, or a double-click file in the release zip; §5, §7.1a), backed by the T1 installer spike (`docs/installer-spike.md`); OBS 31 to 33; the hotkey script pre-sets its five keys when none are saved (§8.12); the dock reads an installer connection file and flags an overlay that points at an old copy (§8.13); ACs 33 to 39 added. The manual install (§7.1, AC 32) is unchanged.

## 1. Product summary

Live Counter for OBS lets a livestream operator display and control an animated numeric counter in OBS. The operator counts up or down manually, runs the counter automatically, corrects the value mid-session, reverses direction, or jumps to a specific number. An optional text template such as `HALLELUJAH × {count}` animates with the number.

Everything lives inside OBS: a control panel loaded as a Custom Browser Dock, a transparent overlay loaded as a Browser Source, and a small Lua script (added once via Tools → Scripts) that provides native OBS hotkeys. There is no separate application, no local server, no installer. "Installation" is copying a folder of files and completing a one-time in-OBS setup.

The tool must work without internet access and must survive dock reloads, overlay reloads, and OBS restarts without losing the count.

## 2. Background

Livestream teams sometimes need a live count for activities that do not follow a clock — e.g. a congregation deciding mid-service to shout "Hallelujah" 50 times. Countdown timers cannot follow a crowd; manually editing text sources is too slow. The operator needs large, safe, correctable controls that live where they already work: inside OBS.

Prior art informing this design: upgradeQ/Counter (OBS-native hotkeys via scripting — the pattern adopted here), Entrivax/OBS-counters-overlay (browser-source counters), OBS's bundled countdown.lua (already used on the target machine). This product differs in its guardrails, presets, live-safety indicators, mid-session correction tools, and crash recovery.

## 3. Users and context

- **Primary user:** a livestream operator at the owner's church, possibly non-technical, controlling other production tools simultaneously, under live pressure. Needs large, unambiguous controls in a narrow OBS dock.
- **Machines:** the church streams from either a Mac or a Windows PC (both must work). The development machine is an Apple Silicon Mac running OBS 32.1.2.
- **Known target-machine facts:** OBS hotkey focus behaviour is set to "never disable hotkeys" (hotkeys fire even when OBS is unfocused); Studio Mode is in use; OBS scripts (Lua and Python) are already configured, so the Tools → Scripts flow is familiar.

## 4. Goals

1. Manual and automatic counting in either direction, with reverse available in both modes.
2. Mid-session corrections: +1, −1, undo, jump-to-value, reset — all safe under pressure.
3. Strict range guardrails enforced in the state engine, not just by disabled buttons.
4. A transparent animated overlay with optional text template.
5. A live progress readout: current value, target, percentage, direction, mode, status.
6. Reusable presets with title and description.
7. The count survives dock reloads, overlay reloads, and OBS restarts.
8. Native OBS hotkeys for the core actions, configured in OBS's own Hotkeys settings.
9. Clear live-safety signals: the operator always knows when the overlay is visible to the audience.
10. Fully offline. No telemetry.

## 5. Non-goals

- No separate helper application, local web server, or system-tray process.
- No native C++ OBS plugin.
- No signed or native installers, code signing, or notarization (private use). A script installer is in scope (v1.2): one command pasted into Terminal or PowerShell, or a double-click file inside the release zip (§7.1a). It is plain text the operator can read, it needs no admin rights, and the README explains the one-time Gatekeeper or SmartScreen prompt for the double-click files.
- No cloud accounts, sync, or remote/phone control.
- No voice/keyword detection.
- No multiple simultaneous counters.
- No arbitrary operator-supplied HTML.
- No audio, confetti, or particle effects.
- No automatic looping at completion.
- No auto-update mechanism (update by running the installer again, or by replacing the files by hand; version visible in the dock).

## 6. Architecture

Three artifacts, all loaded by OBS itself:

1. **Dock (`dock.html`)** — a Custom Browser Dock. It is the **single authoritative owner of all state**: the counter state machine, the automatic timer, presets, and the active session. It renders the three-view control UI.
2. **Overlay (`overlay.html`)** — a Browser Source with a transparent background. A **pure renderer**: it holds no timer and no authoritative state; it renders the state broadcast to it and reports its OBS visibility events back.
3. **Hotkey bridge (`counter-hotkeys.lua`)** — an OBS script registering native OBS hotkeys (+1, −1, undo, pause/resume, show/hide). On keypress it forwards a command event to the pages. Because hotkeys are OBS-native, they appear in OBS Settings → Hotkeys like every other shortcut and are triggerable by Stream Deck's OBS integration.

**Message bus and storage — OBS's own machinery:**

- All components connect to the machine-local **obs-websocket server** (bundled with OBS, 5.x protocol). Pages communicate via `BroadcastCustomEvent`. The Lua bridge injects commands through the **settings channel** validated in Phase 0: it writes command JSON (with a nonce) into a dedicated hidden text input's settings, which obs-websocket relays to the pages as `InputSettingsChanged` events. (The proc-handler route into the obs-websocket request API fails Lua's type check, and no official `obs_websocket_call_request` script binding exists in OBS 32's Lua environment — both verified in Phase 0.)
- **Persistence:** after every state change, the dock writes the session and presets to `localStorage` (synchronous, survives OBS restarts in the CEF profile) and mirrors them to obs-websocket **persistent data** (second copy, readable by any client). Both records carry a `schemaVersion`.
- **OBS status** (source in Program, Studio Mode, scene lists) comes from obs-websocket requests/events, plus the overlay's own `window.obsstudio` events, which work with zero configuration.

**Degraded modes (explicit):**

- **obs-websocket off / misconfigured:** the dock still counts and persists locally — no count is ever lost — but the overlay cannot receive updates and hotkeys cannot reach the dock. The dock and overlay each show a prominent, plain-language setup banner. The websocket is therefore a **required** part of setup, verified by the built-in diagnostic.
- **Dock closed or unloaded:** the state owner is gone; the overlay keeps rendering the last state and shows a subtle "control panel closed" hint if the dock's heartbeat (a periodic state broadcast every 2 s) stops for more than 6 s. An automatic run does not tick while the dock is unloaded; on reload the dock restores the session **Paused** (auto mode) or ready (manual mode) from storage.
- **Overlay disconnected:** counting continues unimpeded. The dock shows a non-blocking banner ("Overlay not rendering — count continues; audience may not see updates"), suppressed when the disconnect is operator-initiated (Hide, completion-hide) or OBS reports the source hidden. No control lockout.

**Feasibility gate (Phase 0) — PASSED 2026-08-01** on OBS 32.2.1 / obs-websocket 5.7.4 (full evidence: `docs/phase0-results.md`): (a) Custom Browser Docks load `file://` URLs ✓; (b) pages exchange `BroadcastCustomEvent` messages ✓; (c) both `localStorage` and obs-websocket persistent data survive an OBS restart ✓; (d) the Lua hotkey bridge works via the settings channel ✓ (the proc-handler route and the hoped-for official script binding both proved unavailable — the settings channel is the locked mechanism). The v1.0 helper-app fallback architecture is retired. Bonus confirmations: `window.obsstudio` is present in dock and source pages, and `file://` pages are secure contexts with `crypto.subtle` (websocket auth needs no JS-crypto fallback).

## 7. Core user flows

### 7.1 One-time setup

1. Copy the Live Counter release folder (`live-counter-for-obs`, a flat folder holding `setup.html`, `dock.html`, `overlay.html`, `counter-hotkeys.lua`, the README and the install guide) to the streaming machine (any stable path).
2. In OBS: Tools → WebSocket Server Settings → enable the server, note the port (4455) and password. Authentication stays **on**.
3. In OBS: Docks → Custom Browser Docks → add the dock URL (a `file://` URL shown in the README and copyable from `setup.html` — a static helper page that sits beside the dock and overlay pages, in `dist/` for the repo build and at the top of the release folder; opened by double-clicking it in any browser, it derives the correct absolute dock URL and the password-free overlay source URL from its own location).
4. In the dock's first-run screen: paste the websocket password (stored in the dock's local storage; shown as ●●●, editable in Settings).
5. In OBS: add a Browser Source pointing at `overlay.html` — the dock's Diagnostics view and `setup.html` state the exact recommended settings: width/height = canvas resolution, FPS 30 (or 60 to match the project), **"Shutdown source when not visible" unchecked**, **"Refresh browser when scene becomes active" unchecked**. When connected, the diagnostic compares the actual Browser Source settings against these recommendations and names each mismatch with its expected value.
6. In OBS: Tools → Scripts → add `counter-hotkeys.lua`; assign keys in Settings → Hotkeys (modifier combinations recommended, e.g. Ctrl+Alt+= on Windows, Ctrl+Option+= on Mac, so bare keys typed into input fields never collide). From v1.2 the script pre-sets these keys when none are saved (§8.12), so this step is only needed to change them.
7. The dock's **diagnostic panel** confirms each link with a named status: controller storage ✓ / websocket connected ✓ / overlay connected ✓ / hotkey bridge ✓ — each failure state names the exact fix ("WebSocket server is disabled — Tools → WebSocket Server Settings → Enable").

Setup target: under 10 minutes for a first-time user following the README.

### 7.1a One-action install (v1.2)

The main install path from v1.2. The manual steps in §7.1 keep working (AC 32). The exact files, keys and shapes behind each step are proven in `docs/installer-spike.md` (T1).

1. The operator quits OBS, then either pastes one command (Mac Terminal: `curl -fsSL <install page>/install.sh | bash`; Windows PowerShell: `irm <install page>/install.ps1 | iex`) or double-clicks `Install Live Counter.command` (Mac) or `Install Live Counter.bat` (Windows) inside the downloaded zip.
2. The installer, in this order:
   1. Preflight, changing nothing: OBS 31 or later is installed; the OBS settings folder and `user.ini` exist (if not: "Open OBS once, quit it, then run this again."); OBS is not running. If OBS is running, the installer asks the operator to quit it and checks again. It never force-quits OBS, because OBS rewrites its settings when it quits.
   2. Copies the Live Counter files into one fixed folder inside the OBS settings folder, `obs-studio/live-counter/` (Mac `~/Library/Application Support/obs-studio/live-counter/`, Windows `%APPDATA%\obs-studio\live-counter\`). Running again replaces the folder's contents, so the dock URL, the overlay URL and the script path never change.
   3. Saves a timestamped copy next to each OBS file it is about to change.
   4. obs-websocket: server on, authentication on, the existing password kept (one is generated only when there is none), every other setting kept. Authentication is never turned off.
   5. Writes `live-counter-config.js` beside the dock with the port, the password and a revision (§8.13).
   6. Adds the hotkey script to every scene collection, not only the current one. An existing `counter-hotkeys.lua` entry is repointed to the fixed folder with its saved keys kept; each collection ends with one entry.
   7. Adds the `Live Counter` dock last, or repoints an existing one, because it is the change the operator sees.
   8. Reads every changed file back. On any failure it puts the saved copies back and names the fix; on success it prints "Done. Open OBS."
3. The operator opens OBS. The dock is there and connected with no typing, the five hotkeys are pre-set (§8.12), and a short setup in the dock puts the counter in the scene the operator chooses (§7.1b). The installer never adds or changes a Browser Source; an overlay left from an earlier manual install is flagged in the dock and fixed with one click (§8.13).
4. Rules: the Mac installer uses bash and built-in macOS tools only (never Python, Homebrew or Node); the Windows installer is PowerShell 5.1 compatible and needs no admin rights. The operator sees plain progress lines, and every failure names the fix. Running the installer again updates in place and never adds duplicates.
5. The uninstaller (OBS closed, backups first) removes only what the installer added: the `Live Counter` dock entry, the script entries that point into the install folder, and the install folder. It leaves the WebSocket server and Browser Sources alone and says so, one line each.

Setup target with the installer: under 10 minutes from the command to the first +1.

### 7.1b First-time setup (v1.3)

The panel's own first run, after either install. It never puts anything on air.

1. **When it shows.** The first time the panel connects to OBS while no preset is saved and no count has ever been started on this computer, setup opens by itself in place of the tabs. It shows by itself once: **Skip for now** goes to Live, and finishing goes to Live, and either way it never opens by itself again. Status has **Run first-time setup again** at any time. An install that already has presets or a count never sees it unasked. Reset everything clears that it was seen, so it opens again on the next connect. While the panel is not connected, it waits.
2. **Step 1, the words.** What it should say (prefilled `HALLELUJAH × {count}`), Start at and Finish at (checked as in Setup), and Manual or Automatic (Automatic adds how often it counts). A live preview, marked "Preview, not on air", shows the counter at the OBS canvas's shape.
3. **Step 2, the look.** Lower third, Centre or Corner badge, and Small, Medium or Large (×0.75, ×1 and ×1.33 of the look's standard sizes). The preview follows.
4. **Step 3, the motion.** Pop (marked Suggested and picked), Fade, Slide up, Flip or No motion. Picking one plays it in the preview; **Play it again** replays it.
5. **Step 4, the scene.** The scene list from OBS, in OBS's order, with the Program scene picked and tagged "In Program now". **Add to <scene>** puts the counter in that scene password-free: it adds the existing overlay source when there is one elsewhere, fixes it when the scene already has it, and creates it only when there is none, so it never makes a second one. With Studio Mode on, one line says the counter reaches Program at the next Transition. Not connected, the step says so with **Try now** and **Do this later**.
6. **Ready.** Checks for the connection, the scene and the +1 key, a preset name (prefilled "Sunday service"), **Save and go to Live** (saves the preset; Live opens with it marked LAST USED and no count started) and **Go to Live without saving**.
7. **Nothing on air by surprise.** Setup starts no count, so the overlay it adds draws nothing, even in the Program scene. Starting from Live afterwards uses the live-safety confirm (§8.11): the panel learns the new overlay source as soon as the add finishes, so a Start straight after setup still asks first when viewers can see it.

### 7.2 Create and save a preset

1. **New preset** → enter start and finish values and control mode.
2. Optionally configure template text, style, animation, completion behaviour.
3. Preview in the embedded preview (test animation renders **only** in this embedded preview, never on the live overlay).
4. **Save preset** → required title, optional description → appears in the preset library.

### 7.3 Run a manual counter

1. Load a preset (or configure an unsaved session) → **Start session**; current value = start value.
2. Show the overlay; use OBS as usual to bring the scene to Program.
3. Tap **+1 / −1 / Undo / Jump to** as needed; at either range boundary, movement past it is rejected by the engine and the corresponding control disables.
4. End the session or hide the overlay.

### 7.4 Run an automatic counter

1. Load an Automatic-mode preset → **Start session** → **Start counting**.
2. **Pause / Resume / Faster / Slower / Reverse** while running; manual corrections (+1, −1, Undo, Jump) work without leaving automatic mode.
3. At the active boundary the counter stops and applies the configured completion behaviour.

### 7.5 Recovery

1. **Dock reloads:** it re-reads the session from storage and resumes broadcasting. An automatic session that was Running restores as **Paused** with a prominent Resume control (the dock was the timer; a gap already occurred and the operator must reconcile with reality).
2. **Overlay reloads:** it renders the current authoritative value immediately — never 0, never a replay of missed animations, no unstyled-font flash (§10.3).
3. **OBS restarts (or crashes):** the dock restores the last persisted session in Paused state; the operator explicitly chooses Resume or End session.

## 8. Functional requirements

### 8.1 State model

Two orthogonal session fields:

- `mode ∈ {manual, automatic}` — switchable mid-session from the Live view; the preset's mode is only the starting value.
- `status ∈ {idle, running, paused, complete}` — `running`/`paused` describe **only the automatic timer**. Manual count commands (+1, −1, Undo, Jump) are accepted in any status except where a boundary forbids the specific movement. In manual mode, status is `idle` until completion.

**Session record** (persisted after every change): presetId?, startValue, finishValue, currentValue, direction (`up`/`down`), mode, status, intervalSeconds, overlayVisible, hiddenByCompletion (true only while a hide/hold-then-hide completion is the reason the overlay is hidden — distinguishes completion-hide from operator-hide), undoStack (bounded, most recent last), completionConfig, schemaVersion, revision (monotonic integer), updatedAt. Persisted `status` is authoritative on reload — never re-derived from value/direction (status is path-dependent by design).

**Preset record:** id, title (required), description?, startValue, finishValue, mode, intervalSeconds, template?, style, animation (type, target, durationMs), completion, schemaVersion, createdAt, updatedAt. A preset never stores live progress.

Only one active session exists at a time.

### 8.2 Range, direction, movement

- Values are whole numbers in [0, 999,999]; start ≠ finish; the range is inclusive.
- Initial direction derives from the range (start < finish → up); **Reverse is available in both modes** and flips the active direction immediately.
- Step is 1. The engine rejects any command that would move outside [min(start,finish), max(start,finish)] — guardrails live in the engine, not the UI.
- Numbers render without grouping separators, identically in dock and overlay, using tabular numerals (`font-variant-numeric: tabular-nums`) so digit changes never shift layout.

### 8.3 Manual controls

**+1**, **−1**, **Undo**, **Jump to**, **Reverse**, **Reset** (confirmation required; not undoable; returns to start value and clears the undo stack), **End session** (§8.7).

- **Undo** reverts the most recent **operator-initiated** state change (+1, −1, Jump, Reverse — automatic ticks are never undo targets and never displace undo entries). The undo stack holds the last 20 such actions. Undo restores value and direction; Undo from `complete` re-enters the prior status and re-shows an overlay hidden by completion.
- **Jump to** is two-step: type the value, then a large **Apply** button showing the delta preview (`43 → 50`). Enter alone never commits before the preview is visible; nothing changes on keystroke. Out-of-range input shows the allowed inclusive range inline and changes nothing. Jumping **to the active boundary triggers completion** like any other count change.
- +1/−1 are **never debounced, throttled, or disabled during animations** — only at the range boundary in that direction. Every accepted action produces immediate dock feedback (e.g. a brief `+1 ✓ 24` flash) so the operator never double-taps out of uncertainty.

### 8.4 Automatic controls

- **Start counting / Pause / Resume**, **Faster / Slower** stepping through fixed levels (seconds per count): 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10. Speed changes take effect on the next tick and preserve accrued time.
- Rate display reads `1 count every X seconds`. Counting interval and animation duration are separate controls and are never both labelled "speed."
- The timer runs in the dock on a **monotonic clock** (`performance.now()`): over any 10-minute run at rate R, emitted counts equal elapsed×R ±1, immune to wall-clock changes. On resume from system sleep the session auto-pauses.
- Manual corrections during a run do not stop the timer.

### 8.5 Completion

- The **active boundary** is the boundary in the current direction of travel. Reaching it — by tick, ±1, or Jump — sets `status: complete` and fires the completion behaviour. Reaching the *opposite* boundary merely disables further movement that way; it never completes.
- Behaviours: **Hold** (default), **Hide**, **Hold-then-hide (N seconds)**. Hiding is **render-level** in the overlay (works without obs-websocket write access and can animate out); it never toggles the OBS source.
- The engine itself performs the hide for kind **Hide** in the same transition that completes; **Hold-then-hide** hides via a dock-issued `completionHide` command after the configured seconds. Both set `hiddenByCompletion`.
- Any valid count-changing action away from the boundary exits `complete` (manual → `idle`, automatic → `paused`) and cancels a pending hold-then-hide timer; the overlay re-shows **iff `hiddenByCompletion` is set** (an operator-hidden overlay is never force-shown). Operator Show/Hide always clears the flag.

### 8.6 Progress display

The dock continuously shows: current value (dominant), `X of Y` (Y = configured finish), percentage, direction, mode, status, and rate when automatic. Percentage = `|current − start| / |finish − start| × 100`, rounded to the nearest integer; the denominator never changes on Reverse. Example: `23 of 50 · 46% · Counting up · Manual`. Paused and Running are visually unmistakable, not colour-only.

### 8.7 Sessions, presets, End session

- The active session persists after every count-changing action and material config change.
- **End session** opens one confirmation with two explicit actions: **End & keep overlay visible** / **End & hide overlay**. "Keep visible" stores a frozen final-render snapshot (template + value + style) outside the session; the overlay serves it across reloads until hidden or a new session starts. Ending clears active progress; it never deletes presets.
- Loading a preset mid-session prompts: **Restart at new start value** or **Keep current value** (clamped into the new range with a visible warning if outside).
- **Update session (2026-08-02, operator feedback: "when I start a session, I'd like to go to setup and 'update session' which updates say the size or maximum count etc of the ongoing session").** While a session is active, Setup offers **Update session** alongside Start session. It applies the edited configuration to the running session **without restarting it and without losing the current count**: range (start/finish), automatic interval, completion behaviour, and all presentation (layout, label, styles, animation). Rules (final, as shipped after the 2026-08-04 design rounds):
  - The current value is clamped into the new inclusive range; when clamping occurred the operator is warned **where they land** (on the Live view they are navigated to), not only on the Setup pane they just left.
  - The counter never auto-completes as a result of a reconfiguration — a value landing on the new active boundary holds there; completion is only ever reached by counting into it. A session already `complete` whose boundary moved away returns to its pre-complete status. A pending hold-then-hide window is re-evaluated against the new completion config.
  - **Undo history is cleared only when the range changed** (older entries could reference values outside it); label-, interval-, completion- or presentation-only updates keep it.
  - **Setup never changes the session's mode.** Manual↔Automatic is switched from the Live view only; with a session active, Setup's Mode field is a disabled read-out, and a loaded preset with a different mode shows a note pointing at the Live toggle.
  - **An unchanged value is always valid.** In particular, a session's existing interval passes validation even if it is not on the speed ladder — validation applies to values the operator changes, never to state carried over unchanged.
  - Update is **field-aware**: it applies the fields the operator actually edited and carries everything else over from what is live — a stale form value can never silently overwrite a live one. Setup pre-fills untouched fields from the running session (including its live presentation), and a persistent notice appears whenever the form differs from what is running.
  - Presentation applied to a running session **persists across dock reloads** (stored alongside the session, taking precedence over re-derivation from the originating preset).
- Presets: create, save, load, update, duplicate, delete (with confirmation). Stale-edit conflicts (preset changed since loaded) require explicit overwrite confirmation.
- **Export/import (added to scope 2026-08-01):** Export copies all presets as a JSON text block to the clipboard; import accepts a pasted block. Imports validate every preset through the schema/migration pipeline and are all-or-nothing on any failure; imported presets get fresh ids and never overwrite existing ones (title collisions gain an "(imported)" suffix). This is the supported way to move preset setups between computers.

### 8.8 Display text and layout

**Layout gallery (added to scope 2026-08-02, operator feedback).** The overlay's shape is chosen from a visual gallery of six layouts, each shown as a clickable thumbnail in Setup with the live preview updating on selection:

Layouts are **named from the counter's point of view** (operator feedback 2026-08-02: "text after / text below are a bit confusing — let's use counter as the keyword, so counter above puts the number on top"). Stored enum values are unchanged so no migration is needed; only the operator-facing names differ.

| Stored value | Operator-facing name | Shape | Label text |
|---|---|---|---|
| `numberOnly` | **Counter only** | `23` | ignored |
| `textBefore` | **Counter right** | `HALLELUJAH × 23` — label, then counter | plain label |
| `textAfter` | **Counter left** | `23 TIMES` — counter, then label | plain label |
| `textAbove` | **Counter below** | label on top, counter beneath | plain label |
| `textBelow` | **Counter above** | counter on top, label beneath | plain label |
| `textBehind` | **Counter in front** | counter in front, oversized ghost label behind | plain label |

- **Inline vertical alignment (2026-08-02, operator feedback):** in the two inline layouts (**Counter right** / **Counter left**) the label is vertically **centred** against the counter, not sat on its baseline — a large counter beside a small label otherwise reads as bottom-aligned. Stacked and behind layouts are unaffected.
- **The label is always plain text and `{count}` is never required** (corrected 2026-08-02 — the earlier rule made `textBefore` and `textAfter` render identically, defeating the gallery). The layout alone decides where the number sits relative to the label, so the Setup field reads "Label text" and no layout blocks Save or Start for a missing token.
- **Token as a power/compatibility path:** if the label does contain `{count}`, it is honoured — inline layouts split on it (the token then dictates placement) and stacked/behind layouts substitute it. Setup shows a neutral note when a token is present, explaining that it sets where the number goes. This keeps pre-gallery presets (whose templates carry the token) rendering exactly as before.
- **Whitespace in the label is literal** (2026-08-02, operator feedback): spaces the operator types — leading, trailing, or repeated — render exactly as typed in both the preview and the overlay. The label is never trimmed on save and never collapsed on render, so `HALLELUJAH × ` keeps its gap before the counter.
- Live example renders with the current value in the chosen layout.
- Templates are plain text, HTML-escaped before rendering. A hostile template (e.g. containing `<img onerror=…>`) renders inert as literal text — covered by an acceptance test.
- MVP glyph coverage is the bundled fonts' Latin repertoire; the editor warns when template characters fall outside it.

### 8.9 Visual configuration

Typeface (bundled, OFL-licensed set with license files shipped — e.g. Inter, Oswald), weight, number size, text size, colours, alignment, optional outline/shadow, optional background colour+opacity, padding. Overlay background transparent by default. Fonts load as local files via `@font-face`; the overlay gates first paint on `document.fonts.ready` so a reload never flashes an unstyled or blank counter.

### 8.10 Animation

- Types: None, Scale/Pop, Fade, Slide Up, Flip — applied to number, text, or both; duration 100–2000 ms.
- **Interrupt semantics:** an accepted count change cancels any in-flight transition and starts one new transition from the current visual state toward the latest authoritative value. At most one transition is ever in flight; the final rendered value always equals the authoritative value. When the automatic interval is shorter than the configured duration, the dock shows a one-line hint and behaviour follows the interrupt rule.
- Animations are restricted to compositor-friendly properties (`transform`, `opacity`) — no animated layout, shadows, or filters — so the overlay cannot degrade OBS rendering.
- **Test animation** exists only in the Setup view's embedded preview and never touches the live overlay. It must animate **exactly what a real count change would animate** for the chosen target and layout — number only, label only (the ghost when the layout is Counter in front), or both — using the same target-selection logic as the overlay renderer, so the rehearsal cannot mislead the operator about what the stream will do.

### 8.11 Overlay visibility and live safety

- **Show/Hide overlay** controls are render-level (§8.5). The OBS source's eye state is displayed read-only when available; the product does not toggle it in MVP.
- **LIVE detection layers:** primary — the overlay's `window.obsstudio` `obsSourceActiveChanged` / `obsSourceVisibleChanged` events relayed to the dock (zero configuration); secondary — obs-websocket `GetSourceActive.videoActive`, with the client OR-ing the high-volume `InputActiveStateChanged` event flag (1<<17) into its subscription and re-polling on reconnect. "In Preview" is best-effort and labelled `SHOWING (PREVIEW)` (derived from `videoShowing`); no recursive scene-walk in MVP.
- The Live view always shows a state chip — **LIVE / SHOWING / HIDDEN / UNKNOWN** — above the count controls.
- **Chip precedence (locked for Phase 3):** each detection layer reports `active`/`showing` as true / false / unknown, and is trusted only while fresh (overlay relay — while the overlay's heartbeat is current on any transport; websocket — while identified, re-polled on identify and periodically). Merged `active`/`showing` is the OR of trusted layers. The chip reads: **LIVE** when the source is active and the content is render-shown; **HIDDEN** with a "source is live in Program" detail when the source is active but the operator has render-hidden the content (the audience currently sees nothing — the detail plus the armed warning carry the danger); **SHOWING (Preview)** when `videoShowing` without active; plain **SHOWING/HIDDEN** from the render-level flag when no layer reports activity but an overlay page has been seen recently; **UNKNOWN** only when neither an overlay page nor a websocket connection provides any basis.
- **Warning condition:** Show overlay warns when the mapped source is **active in Program** — not merely when Studio Mode is off (a source shown into the current Program scene bypasses transitions even with Studio Mode on). Studio-Mode-off remains a secondary warning case (it arms the warning when source activity is unknown). Bridge-hotkey commands bypass the blocking confirmation — the operator triggering a global hotkey may not be looking at the dock, and a modal would make the hotkey appear dead; the chip and the event log remain the safeguard for hotkey-sourced changes.
- **Live-safety confirm (v0.5, T8):** while the warning condition holds, Start (from Live, Presets or Setup), Start again, End count, Show and Reset everything ask first, every time, in a short confirm that says what viewers will see (for example "Viewers will see 37 change to 0"); off air they act at once. Jump to is its own confirmation and, on air, names the change. Confirms that protect the count itself (replacing a running count, Reset everything) still ask off air, and add the on-air line when on air.
- The setup guide recommends a dedicated scene/source for the counter, and the diagnostic warns if the overlay URL appears in multiple sources (the LIVE badge assumes one mapped source).

### 8.12 Hotkeys

- Via the Lua bridge: +1, −1, Undo, Pause/Resume, Show/Hide — native OBS hotkeys assigned in OBS Settings → Hotkeys, working whenever OBS hotkeys work (on this machine: globally). Stream Deck maps to them through its OBS integration.
- Each bridge command carries a nonce; the dock deduplicates, so a command is never double-applied.
- Pause/Resume maps to the automatic timer only: the dock resolves the toggle against the current status (`running` → pause, `paused` → resume); in a manual-mode session, or with no session, the bridge command is rejected as invalid and logged (§8.13) — it never switches modes. Show/Hide is likewise a toggle the dock resolves against the current `overlayVisible`.
- Setup documentation recommends modifier-key combinations to avoid collisions with typing and native OBS bindings.
- Suggested keys (v1.2): when `counter-hotkeys.lua` loads into a scene collection that has no saved value for a Live Counter hotkey, it assigns that hotkey's suggested key: Ctrl+Option on a Mac, Ctrl+Alt on Windows, with = − Z P H for +1, −1, Undo, Pause/Resume, Show/Hide. A key the operator cleared is a saved (empty) value, so it stays cleared; saved keys are never replaced. This lives in the script itself, so the manual install gets the same keys. OBS allows one key on two hotkeys, so a suggested key the operator already uses elsewhere fires both; the README says how to change it.
- In-dock keyboard shortcuts (when the dock has focus) are a bonus, suppressed while any input field is focused.

### 8.13 Storage and diagnostics

- Writes go to `localStorage` (primary) and obs-websocket persistent data (mirror) with `schemaVersion` on every record; newer code reads all older schema versions or refuses non-destructively. Corrupt records are quarantined with a visible warning — never silently wiped.
- A rotating in-storage event log (bounded) records lifecycle events, connects/disconnects, every rejected command with its reason, and websocket status changes. The diagnostic panel shows version, connection states, and offers one-click **Copy diagnostics** for support.
- Storage write failure: the in-memory session keeps running, a persistent warning shows, and the event log records the failure.
- Installer connection file (v1.2): `dock.html` loads an optional `live-counter-config.js` from its own folder, written only by the installer, setting `window.LIVE_COUNTER_CONFIG = { port, password, revision }`. When `revision` differs from the last revision the dock applied (saved with the dock's settings), the dock adopts `port` and `password`, saves them, and records the revision; when it is the same, the settings saved in the dock win, so a password typed in the panel after an install is not overwritten. A missing file is normal (the manual install has none): no banner and no event-log line. A malformed file is ignored with one event-log line that names what was wrong. The password never appears in the event log, Copy diagnostics, any URL or any screenshot; the file is never tracked in git and never shipped in the release zip. Copy diagnostics adds `Connection: from installer (revision <revision>)` or `Connection: typed in this panel`.
- Overlay address check (v1.2): when connected, if the overlay Browser Source in the current program scene has a URL in a different folder from the dock, Diagnostics and the Live view (beside its add-overlay button, shown while no session is running) show "The overlay points at an old copy of Live Counter." next to **Fix overlay settings**, whose confirmation names the address it will write. After Fix the note clears.

## 9. Interface structure

Four dock views — **Presets** (search, create, load, duplicate, edit, delete, export/import; shows title, range, mode, updated date), **Setup** (below), **Live** (below), **Diagnostics** (connection checklist, settings, overlay/dock URLs, event log, reset).

**Any width (v1.3).** OBS opens a new panel docked about 80 px wide, and the installers can't change that without rewriting the operator's whole window layout (`docs/installer-spike.md`, "The panel's first size"). So the panel fits whatever width it gets: under 300 px it shows one line, "Drag the panel's edge to make it wider.", and its rows wrap so nothing is cut off; under 160 px only that line shows.

**Setup view structure (specified 2026-08-02, operator feedback: "I need the setup to be very simple and to have a preview to show the person setting up what the end result looks like before they get started").** Top to bottom:

1. **Live preview, always visible** — a true WYSIWYG rendering of the overlay at the current settings, updating on every keystroke and every control change. It must be produced by the **same rendering code as the overlay itself** (a shared presentation module), not a lookalike, so the two can never drift. It carries a visible **"Preview"** caption so it is never mistaken for the live output, and it **stays pinned below the tab bar while the operator scrolls** the rest of Setup — the point of the preview is to watch it while changing settings further down.

**Tab bar** — pinned to the top of the dock at all times; scrolling a long view (Setup in particular) must never scroll the tabs out of reach.
2. **Counter** — Start and Finish on one row, two columns; mode; interval when Automatic.
3. **Layout** — the six-thumbnail gallery, named from the counter's point of view (§8.8).
4. **Label** — its own group: label text, size, colour.
5. **Counter style** — its own group: size, colour. Typeface applies to both and sits with the counter group.
6. **Animation** — type, target, duration, Test animation.
7. **Completion** — behaviour and seconds.
8. Save preset (title only) / Start session. **Save preset is always enabled (2026-08-04, operator feedback):** clicking it with a missing title (or any invalid field) does not save — it puts the offending fields into a visible error state naming what is needed ("Title is required to save"), focusing the first one. **A successful save confirms visibly** ("Preset '<title>' saved ✓") near the button, clearing on the next edit; an update to an existing preset confirms as "updated".

**Preset descriptions are not exposed** (operator: "no use for description"). The field remains in the stored schema for compatibility and is always null for presets created after this change; the Presets list shows title, range, mode and updated date.

**Live view control hierarchy (specified 2026-08-02, operator feedback).** Ordered by frequency of use under pressure, with slip-resistance for destructive actions:

1. **Readout** — giant current value, progress line, status chip. Dominant, top.
2. **Primary** — **+1** then **−1**, side by side, the largest targets on screen with `+1` visually dominant (most-used action gets the biggest target). `+1` precedes `−1` in both DOM and visual order.
3. **Secondary** — Undo, Jump to. Medium, one row.
4. **Automatic cluster** — Start/Pause, Faster, Slower, rate readout. Rendered only in Automatic mode.
5. **Utility** — Show/Hide overlay toggle.
6. **Destructive** — Reset and End session: small, muted, danger-styled, below a visual divider, each behind its existing confirmation.

**Reverse** is an Automatic-mode control only. In Manual mode it is hidden: `+1`/`−1` already move both ways, so its only effect there is changing which boundary completes — confusing for the operator, and the engine retains the capability for Automatic.

**Clipboard (extended 2026-08-04, operator feedback: "i still can't copy and paste within the label text, title input fields").** OBS browser docks do not receive the OS clipboard shortcuts, so the dock implements keyboard clipboard itself: a document-level handler makes **Cmd/Ctrl+C, X, V and A** work in **every** editable field (inputs and textareas) — copy/cut of the selection, paste at the caret replacing any selection, select-all scoped to the field. A clipboard denial on paste surfaces the same "Clipboard blocked — type it in manually" hint as the Paste buttons, near the focused field. The explicit **Copy**/**Paste** buttons (password, preset import/export, URLs) remain as the discoverable path. Keyboard clipboard handling must never trigger the Live view's global count shortcuts and must survive the dock's focus-preserving re-renders.

The Live view remains fully usable at 300 px dock width; primary controls never rely on hover or scroll off-screen.

## 10. Non-functional requirements

1. **Reliability:** no count command silently lost or double-applied; the dock processes commands serially against a single state owner; a seeded 1,000-action randomized soak (mix of all commands, bursty timing, injected page reloads and websocket reconnects, oracle = replaying the seed through the pure engine) passes with no out-of-range value, no lost/duplicated command, and dock/overlay convergence.
2. **Responsiveness:** command-to-overlay update ≤ 100 ms on the same machine (excluding configured animation time); dock acknowledges each command immediately from the authoritative state.
3. **Performance:** overlay animation work stays on the compositor; running the heaviest animation at the fastest interval for 60 s in a 1080p60 project adds no OBS render-lag frame skips.
4. **Security/privacy:** localhost websocket only; authentication on. The password is stored in the dock's local storage and embedded as a query parameter in the overlay URL that the dock's Diagnostics view generates (the static `setup.html` and the auto-created Browser Source use the password-free URL form) (the overlay must authenticate too but has no input UI; that URL lives in OBS's scene collection on the same local disk where OBS itself stores the websocket password in plaintext — same trust domain, verified in Phase 0). From v1.2 the installer also writes the password into `live-counter-config.js` in the install folder, inside the same OBS settings folder as obs-websocket's own `config.json`; it is never put in a URL, in `user.ini` or in the scene collection. All operator text escaped; no internet-loaded assets; no telemetry.
5. **Compatibility:** OBS 31.x to 33.x (v1.2; 33.0.0 is the current stable); macOS (Apple Silicon dev machine) and Windows x64 (validated on the church machine or a Windows VM during Phase 4).
6. **Accessibility:** keyboard accessible dock; status never colour-only; WCAG 2.2 AA contrast; dock respects `prefers-reduced-motion` (overlay animation is content and is operator-chosen).

## 11. Acceptance criteria

1. Preset 0→50 at 49: +1 → 50, `+1` disables, status `complete`, Hold keeps 50 visible.
2. At 50, +1 via UI, hotkey, or raw command is rejected by the engine; overlay stays at 50.
3. At 23, −1 → 22 in dock and overlay; the configured animation plays once.
4. Automatic upward at 27, Reverse → next tick renders 26.
5. Range 0→50, Jump preview `→ 37`, Apply → both clients show 37, progress 74%.
6. Jump input 51 → inline error naming range 0–50; no state change; Enter without visible preview commits nothing.
7. After 22→23, Undo → 22. After Reverse, Undo restores the prior direction. Rapid +1 ×5 then Undo ×5 restores the original value exactly.
8. Automatic session Running; dock reload → session restores **Paused** at the correct value with Resume prominent; no counts double-fire.
9. Overlay reload at 31 → first painted frame shows 31 in the configured font (no 0, no unstyled flash).
10. OBS quit (and separately: force-kill) at 31 → relaunch → session restored at 31, Paused; presets intact.
11. Template `HALLELUJAH × {count}` at 23 renders `HALLELUJAH × 23`; template `<img src=x onerror="document.body.innerHTML=''">× {count}` renders as literal escaped text and the overlay DOM is unaffected.
12. Scale/Pop on both targets: 10 rapid +1s within 3 s with a 1000 ms duration yield exactly +10, at most one transition in flight, final value correct in both clients.
13. Hide completion at boundary: overlay content hides with no obs-websocket write involved. Hold-then-hide(5): operator +1 at t=2 s cancels the hide, exits complete.
14. Show overlay while the mapped source is active in Program → blocking warning (asked every time since v0.5; see §8.11 Live-safety confirm); with Studio Mode off and source activity unknown → warning also fires; the state chip reads LIVE whenever `videoActive`/`obsSourceActiveChanged` reports the source active and the content is render-shown (render-hidden + source-active reads HIDDEN with a "source is live in Program" detail, per §8.11 chip precedence). A bridge-hotkey Show bypasses the modal and is logged.
15. Preset saved with all settings; OBS restart; load → every counter, text, style, animation, completion setting restored (schemaVersion respected).
16. Count-down preset 50→0 at 40 shows `40 of 0 · 20%` (or the spec'd equivalent wording) — never NaN.
17. obs-websocket disabled mid-session: dock keeps counting and persisting; both pages show the named setup banner; re-enabling reconnects without reload.
18. Hotkey +1 fires while OBS focus is on the main window (dock unfocused) → count increments exactly once (nonce dedup verified under repeat).
19. Dock closed during automatic run → overlay shows "control panel closed" hint within 6 s and holds the last value; dock reopened → session Paused at that value.
20. Storage quota exhausted (fault injection) → session continues in memory with a visible warning; no crash; event log records it.
21. Export copies a JSON block containing all presets; on a fresh profile, importing that block restores every preset with all settings intact (per AC 15); importing malformed JSON or a block containing any invalid preset changes nothing and shows an inline error.
22. Each of the six layouts (§8.8) renders its documented shape on the overlay with the same value and style; switching layout in Setup updates the preview without touching the live session or broadcasting state. With a token-less label, `textBefore` places the number after the label and `textAfter` places it before — the two are visibly different. No layout blocks Save or Start for a missing `{count}`; a label containing one still renders per the compatibility path.
23. With the OS clipboard shortcuts unavailable (OBS dock), the Paste buttons populate the websocket-password and preset-import fields, and the Copy buttons place the overlay URL and the preset export on the clipboard; a clipboard denial surfaces the select-to-copy fallback rather than a false success.
24. A preset saved before the layout gallery existed (schema v1) loads after upgrade with a sensible layout inferred (inline when its template carries `{count}`, number-only when it has no template) and all other settings intact.
25. The Setup preview is generated by the same presentation code as the overlay: for every layout, and for label text, sizes, colours and typeface, what Setup shows matches what the overlay renders. Typing in the label updates the preview on each keystroke.
26. Diagnostics offers a guarded **Reset everything** action that clears all stored counter data (settings, presets, session, snapshot, log, and the persistent-data mirror when connected) and returns the dock to its first-run state (on an installed machine, the installer's connection settings come back), so a first-time setup can be rehearsed from scratch.
27. With a session running at 23 of 50, editing Setup's finish value to 30 plus the label and styles and choosing **Update session** leaves the count at 23, shows progress against 30, and repaints the overlay with the new presentation — no restart, no lost count. Changing the range to one that excludes the current value clamps it and warns; a value landing on the new active boundary does not fire completion.
28. A label typed with leading, trailing or repeated spaces renders those spaces exactly in both the Setup preview and the overlay.
29. With the overlay Browser Source configured at the wrong size, FPS, or with "Shutdown source when not visible" checked, the connected diagnostic names each mismatched setting with its expected value; with matching settings it reads ok. The source's eye state is shown read-only when available: a disabled (off) eye shows a note explaining the source is hidden in OBS; an enabled eye, or an eye state that isn't known, shows nothing — there is no separate affirmative "eye is on" line, matching the settings-mismatch check's own silence when everything already matches.
30. With the overlay URL present in two sources, the diagnostic shows the multiple-source warning naming both; with one source, no warning.
31. Typing a label character outside the bundled fonts' Latin repertoire (e.g. `→` or `あ`) shows a non-blocking glyph-coverage warning in Setup naming the character; plain Latin text shows none; the warning never blocks Save or Start.
32. Opening `setup.html` (at the top of the release folder; `dist/setup.html` in the repo build) by double-clicking it in a normal browser shows the correct absolute `file://` dock URL and password-free overlay URL for its location, each with a working copy control, plus the recommended Browser Source settings — with no network access.
33. On a machine with OBS 31 or later installed and opened once, one installer action with OBS closed (the pasted command or the double-click file) is enough: on the next OBS launch the `Live Counter` dock is present and connected without typing a password, the hotkey script is loaded in every scene collection, and the five suggested keys are assigned. With OBS running, the installer changes nothing until the operator has quit OBS.
34. Before changing any OBS file the installer saves a timestamped copy beside it; a failure midway puts every copy back and names the fix. WebSocket authentication is never turned off, and an existing password is reused.
35. Running the installer a second time updates in place: no second dock, no second script entry in any collection, the same dock and overlay addresses, and the session, presets and saved keys kept.
36. The uninstaller removes only what the installer added (the dock entry, the script entries that point into the install folder, the install folder) and leaves the WebSocket server, Browser Sources and everything else as they were.
37. Loading `counter-hotkeys.lua` into a scene collection with no saved Live Counter keys assigns Ctrl+Option (Mac) or Ctrl+Alt (Windows) with = − Z P H to +1, −1, Undo, Pause/Resume and Show/Hide, and the script log reads `Live Counter: default keys applied to 5 of 5`. A key the operator clears stays cleared after OBS restarts, and saved keys are never replaced. The manual install gets the same keys.
38. With `live-counter-config.js` beside the dock carrying a revision the dock has not applied, the dock adopts its port and password and connects with no typing; on the next launch with the same revision, the settings saved in the dock win. A malformed file is ignored with one event-log line; a missing file shows nothing and logs nothing. The password appears in no event-log line, no Copy diagnostics text and no URL, and Copy diagnostics names the connection's source.
39. When connected, an overlay Browser Source in the current program scene whose URL is in another folder than the dock shows "The overlay points at an old copy of Live Counter." in Diagnostics and on the Live tab while no session is running; **Fix overlay settings** names the new address before it writes, and after Fix the note clears. An overlay in the dock's own folder shows no note.
40. On a computer with no preset saved and no count ever started, the first connect to OBS opens first-time setup with the tabs hidden. **Skip for now** opens Live, and setup does not open by itself again after a reload; Status's **Run first-time setup again** opens it. With a preset saved, or a count started before, it never opens unasked. After Reset everything it opens on the next connect.
41. Step 1 refuses Next while Start at and Finish at are invalid and names why; the preview shows the typed words with the start value. Step 2 offers Lower third, Centre and Corner badge and Small, Medium and Large, and Back keeps every answer. Step 3 has Pop marked Suggested and picked, and Play it again replays the chosen motion in the preview.
42. Step 4 lists the OBS scenes in OBS's order with the Program scene picked and tagged "In Program now". **Add to <scene>** creates the password-free overlay in that scene when there is none, adds the existing source when it is in another scene, and fixes it when the scene already has it; it never leaves two overlay sources. With Studio Mode on, the Studio Mode line shows. Not connected, the step shows **Try now** and **Do this later**, and Ready then says the counter isn't in a scene yet.
43. **Save and go to Live** saves a preset with the chosen words, range, mode, look, size and motion under the typed name, and Live opens with it marked LAST USED and no count running. An empty name is refused with "Give the preset a name." **Go to Live without saving** saves nothing.
44. Small, Medium and Large give 0.75, 1 and 1.33 times the look's standard sizes in the saved preset.
45. After setup adds the counter to the Program scene, the overlay shows nothing until a count starts; Start from Live then asks first ("Start <preset> on air?"), and only after confirming does the overlay show the start value.
46. Under 300 px wide the panel shows "Drag the panel's edge to make it wider." and nothing in any tab or setup step reaches past the edge; under 160 px only that line shows, and the panel comes back as it was when widened. The installers never write `DockState`.

## 12. Test plan

- **Engine (Node, vitest):** unit tests for every §8 behaviour; property-based tests (fast-check) proving the value never leaves the range and undo round-trips; timer tests on a controllable clock (no real waits).
- **Protocol/integration:** dock logic against a mock obs-websocket server (Hello/Identify/auth handshake, CustomEvent fan-out, persistent data, reconnect storms, duplicate nonces).
- **Browser (Playwright):** dock views, overlay rendering, all animation types and durations, interrupt semantics, fonts.ready gating, reduced motion, 300 px layout.
- **Soak:** the seeded 1,000-action randomized test of §10.1.
- **Manual OBS checklist (documented):** real dock + overlay + Lua bridge in OBS on macOS, then on the Windows church machine (or VM): setup flow end-to-end, Studio Mode, Program warnings, hotkeys while unfocused, OBS restart recovery, both OBS 31 and 32 where practical.

## 13. Delivery phases

- **Phase 0 — Feasibility gate:** run the existing `feasibility/` probe in OBS; decide inside-OBS vs helper-app fallback (§6). Deliverable: written go/no-go with evidence.
- **Phase 1 — State engine:** pure TypeScript counter engine + preset/session schemas + storage layer with schemaVersion migration; exhaustively tested with zero OBS dependencies.
- **Phase 2 — Dock and overlay:** the three views, overlay renderer, animations, obs-websocket client (auth, reconnect, nonce dedup), storage wiring, diagnostics panel.
- **Phase 3 — OBS integration:** Lua hotkey bridge, LIVE/Preview status layers, warnings, browser-source settings diagnostic, setup screen + README.
- **Phase 4 — Hardening and cross-platform QA:** soak test, fault injection, performance validation in a 1080p60 project, Windows validation, final manual checklist, user documentation.

Each phase ends with a review checkpoint before the next begins.
