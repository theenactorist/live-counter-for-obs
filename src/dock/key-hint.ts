// T8: the words under the Live tab's +1 button that name its key, for
// example "Ctrl Option =" on a Mac or "Ctrl Alt =" on Windows.
//
// Source of truth, in order: the binding the hotkey script reports in its
// 'hello' (the key OBS really has for +1, see counter-hotkeys.lua); `null`
// there means the operator cleared the key, so nothing is shown; no report at
// all (an older script, or none heard yet) falls back to the key the
// installer pre-sets on this system.
import type { BridgeKeyBinding } from '../shared/bridge-contract.js';

export type Platform = 'mac' | 'windows';

export const DEFAULT_PLUS_HINT: Record<Platform, string> = {
  mac: 'Ctrl Option =',
  windows: 'Ctrl Alt =',
};

/** `?platform=mac|windows` (a test seam) wins; otherwise the user agent says. */
export function detectPlatform(param: string | null, userAgent: string): Platform {
  if (param === 'mac' || param === 'windows') return param;
  return /Mac|iPhone|iPad/.test(userAgent) ? 'mac' : 'windows';
}

const NAMED: Record<string, string> = {
  EQUAL: '=',
  MINUS: '-',
  PLUS: '+',
  ASTERISK: '*',
  COMMA: ',',
  PERIOD: '.',
  SLASH: '/',
  BACKSLASH: '\\',
  SEMICOLON: ';',
  APOSTROPHE: "'",
  QUOTELEFT: '`',
  BRACKETLEFT: '[',
  BRACKETRIGHT: ']',
  SPACE: 'Space',
  RETURN: 'Enter',
  ENTER: 'Enter',
  TAB: 'Tab',
  ESCAPE: 'Esc',
  BACKSPACE: 'Backspace',
  DELETE: 'Delete',
  INSERT: 'Insert',
  HOME: 'Home',
  END: 'End',
  PAGEUP: 'Page Up',
  PAGEDOWN: 'Page Down',
  LEFT: '←',
  RIGHT: '→',
  UP: '↑',
  DOWN: '↓',
  NUMPLUS: 'Num +',
  NUMMINUS: 'Num -',
  NUMASTERISK: 'Num *',
  NUMSLASH: 'Num /',
  NUMPERIOD: 'Num .',
  NUMEQUAL: 'Num =',
};

/** "OBS_KEY_EQUAL" to "=", "OBS_KEY_NUM7" to "Num 7", unknown names tidied. */
export function keyName(obsKey: string): string {
  const bare = obsKey.replace(/^OBS_KEY_/, '');
  if (bare in NAMED) return NAMED[bare]!;
  if (/^[A-Z0-9]$/.test(bare)) return bare;
  if (/^F\d{1,2}$/.test(bare)) return bare;
  const num = /^NUM_?(\d)$/.exec(bare);
  if (num) return `Num ${num[1]}`;
  return bare
    .split('_')
    .filter((w) => w !== '')
    .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
    .join(' ');
}

export function formatBinding(b: BridgeKeyBinding, platform: Platform): string {
  const parts: string[] = [];
  if (b.control) parts.push('Ctrl');
  if (b.alt) parts.push(platform === 'mac' ? 'Option' : 'Alt');
  if (b.shift) parts.push('Shift');
  if (b.command) parts.push(platform === 'mac' ? 'Cmd' : 'Win');
  parts.push(keyName(b.key));
  return parts.join(' ');
}

/**
 * `reported`: undefined = the script has not reported (use the default);
 * null = the key was cleared (show nothing); a binding = show it.
 */
export function plusHint(reported: BridgeKeyBinding | null | undefined, platform: Platform): string | null {
  if (reported === undefined) return DEFAULT_PLUS_HINT[platform];
  if (reported === null) return null;
  return formatBinding(reported, platform);
}
