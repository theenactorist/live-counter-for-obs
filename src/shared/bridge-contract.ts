// Task 3.1 — the locked "settings channel" hotkey-bridge contract (Phase 0
// feasibility gate: d5fdec9). `counter-hotkeys.lua` (src/lua/) writes a
// `BridgePayload`, JSON-stringified, into a hidden input's `"text"` setting;
// the dock observes that input's `InputSettingsChanged` event on its OWN
// obs-websocket connection (see src/dock/hotkey-bridge.ts) and decodes it
// with `parseBridgePayload` below. Deliberately independent of `Bus`
// (protocol/bus.ts): that envelope is peer-to-peer dock<->overlay state/
// command traffic over BroadcastCustomEvent; this one is a one-way,
// OBS-native-hotkey-to-dock channel with no overlay involvement at all, and
// a Lua script can only ever write a source's settings — it can never send a
// BroadcastCustomEvent request itself (no such native binding exists without
// the official obs-websocket script binding, which Phase 0 ruled out).
export const BRIDGE_CHANNEL_INPUT = 'LiveCounterCommandChannel';
export const BRIDGE_SETTINGS_KEY = 'text';

export type BridgeCmd = 'inc' | 'dec' | 'undo' | 'pauseResume' | 'showHide' | 'hello';

/**
 * T8: one saved OBS key binding, as obs_hotkey_save() stores it ("key" is an
 * OBS_KEY_* name; "command" is Cmd on a Mac).
 */
export interface BridgeKeyBinding {
  key: string;
  control: boolean;
  alt: boolean;
  shift: boolean;
  command: boolean;
}

export interface BridgePayload {
  app: 'live-counter';
  v: 1;
  cmd: BridgeCmd;
  nonce: string;
  /**
   * T8: the script's 'hello' reports the key bound to +1: a binding, or
   * `null` when the key was cleared. Absent from older scripts (and from
   * every other command), which the dock treats as "not reported".
   */
  keys?: { inc: BridgeKeyBinding | null };
}

const BRIDGE_CMDS: readonly BridgeCmd[] = ['inc', 'dec', 'undo', 'pauseResume', 'showHide', 'hello'];

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * Decodes `inputSettings["text"]` (the raw value obs-websocket hands the
 * dock inside an `InputSettingsChanged` event's `eventData`) into a
 * `BridgePayload`, or `null` for anything that doesn't structurally qualify.
 * Deliberately tolerant, never throws: a non-string value, invalid JSON, the
 * wrong `app`/`v`, an unrecognized `cmd`, or a missing/empty `nonce` all
 * collapse to `null` — the same "reject silently, let the caller decide what
 * to log" shape `bus.ts`'s `isBusMessage` already follows for the sibling
 * dock<->overlay envelope.
 */
export function parseBridgePayload(raw: unknown): BridgePayload | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;
  const { app, v, cmd, nonce } = parsed;
  if (app !== 'live-counter') return null;
  if (v !== 1) return null;
  if (typeof cmd !== 'string' || !BRIDGE_CMDS.includes(cmd as BridgeCmd)) return null;
  if (typeof nonce !== 'string' || nonce.length === 0) return null;

  const payload: BridgePayload = { app: 'live-counter', v: 1, cmd: cmd as BridgeCmd, nonce };
  const keys = parseKeys(parsed['keys']);
  if (keys !== undefined) payload.keys = keys;
  return payload;
}

function parseBinding(raw: unknown): BridgeKeyBinding | null | undefined {
  if (raw === null) return null;
  if (!isPlainObject(raw)) return undefined;
  const { key, control, alt, shift, command } = raw;
  if (typeof key !== 'string' || !/^OBS_KEY_[A-Z0-9_]+$/.test(key)) return undefined;
  return { key, control: control === true, alt: alt === true, shift: shift === true, command: command === true };
}

// T8: tolerant like the rest: a malformed `keys` is dropped, never fatal.
function parseKeys(raw: unknown): { inc: BridgeKeyBinding | null } | undefined {
  if (!isPlainObject(raw) || !('inc' in raw)) return undefined;
  const inc = parseBinding(raw['inc']);
  return inc === undefined ? undefined : { inc };
}
