// T8: the +1 key hint (src/dock/key-hint.ts) and the hello's key report.
import { describe, it, expect } from 'vitest';
import { detectPlatform, formatBinding, keyName, plusHint } from '../../src/dock/key-hint';
import { parseBridgePayload } from '../../src/shared/bridge-contract';

const preset = { key: 'OBS_KEY_EQUAL', control: true, alt: true, shift: false, command: false };

describe('key hint', () => {
  it('defaults to the installer keys when the script has not reported', () => {
    expect(plusHint(undefined, 'mac')).toBe('Ctrl Option =');
    expect(plusHint(undefined, 'windows')).toBe('Ctrl Alt =');
  });

  it('shows nothing when the key was cleared', () => {
    expect(plusHint(null, 'mac')).toBeNull();
  });

  it('names the reported key in each system’s words', () => {
    expect(plusHint(preset, 'mac')).toBe('Ctrl Option =');
    expect(plusHint(preset, 'windows')).toBe('Ctrl Alt =');
    const own = { key: 'OBS_KEY_F9', control: false, alt: false, shift: true, command: true };
    expect(formatBinding(own, 'mac')).toBe('Shift Cmd F9');
    expect(formatBinding(own, 'windows')).toBe('Shift Win F9');
  });

  it('turns OBS key names into short words', () => {
    expect(keyName('OBS_KEY_A')).toBe('A');
    expect(keyName('OBS_KEY_7')).toBe('7');
    expect(keyName('OBS_KEY_NUM7')).toBe('Num 7');
    expect(keyName('OBS_KEY_SPACE')).toBe('Space');
    expect(keyName('OBS_KEY_PAGEUP')).toBe('Page Up');
    expect(keyName('OBS_KEY_SOME_NEW_KEY')).toBe('Some New Key');
  });

  it('detects the platform, with ?platform= winning', () => {
    expect(detectPlatform(null, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('mac');
    expect(detectPlatform(null, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
    expect(detectPlatform('windows', 'Macintosh')).toBe('windows');
    expect(detectPlatform('nonsense', 'Macintosh')).toBe('mac');
  });
});

describe('hello key report in the bridge contract', () => {
  const hello = (extra: string): string => `{"app":"live-counter","v":1,"cmd":"hello","nonce":"1-2-3"${extra}}`;

  it('reads a binding, and null for a cleared key', () => {
    expect(parseBridgePayload(hello(',"keys":{"inc":{"key":"OBS_KEY_EQUAL","control":true,"alt":true,"shift":false,"command":false}}'))?.keys).toEqual({
      inc: preset,
    });
    expect(parseBridgePayload(hello(',"keys":{"inc":null}'))?.keys).toEqual({ inc: null });
  });

  it('accepts an older hello with no keys, and drops a malformed one', () => {
    const old = parseBridgePayload(hello(''));
    expect(old?.cmd).toBe('hello');
    expect(old && 'keys' in old).toBe(false);
    const bad = parseBridgePayload(hello(',"keys":{"inc":{"key":"rm -rf"}}'));
    expect(bad?.cmd).toBe('hello');
    expect(bad && 'keys' in bad).toBe(false);
  });
});
