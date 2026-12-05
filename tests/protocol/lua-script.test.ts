// 2026-09-26 — real-OBS regression guard for src/lua/counter-hotkeys.lua.
//
// OBS Studio 32.2.2 (macOS) aborted the script on load with:
//   Error calling script_load: [...]:82: Error in obs_enum_input_types
//   expected 2..2 args, got 1
// obslua's SWIG binding for `bool obs_enum_input_types(size_t idx,
// const char **id)` has no typemap for the `const char **` out-parameter: it
// demands a second (raw pointer userdata) argument and only ever hands back
// the bool, so the id can never reach Lua. Every `obs_enum_*_types` sibling
// (source/filter/transition/output/encoder/service) has the same shape, so
// the whole family is banned here, not just the one that bit us.
//
// There is no Lua interpreter in this toolchain, so this is a plain text read
// of the source (same approach as readme.test.ts), not an execution test.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_CHANNEL_INPUT, BRIDGE_SETTINGS_KEY } from '../../src/shared/bridge-contract';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LUA_PATH = path.resolve(__dirname, '../../src/lua/counter-hotkeys.lua');

// Drops Lua comments so the presence checks below only pass on real code, not
// on a comment that merely mentions a name. Block comments (`--[[ ]]`,
// `--[==[ ]==]`) first, then line comments. Deliberately naive about `--`
// inside string literals (script_description has one): that can only ever
// hide text, never invent a call, so it cannot produce a false pass for the
// "must not call" check.
function stripLuaComments(src: string): string {
  return src.replace(/--\[(=*)\[[\s\S]*?\]\1\]/g, '').replace(/--[^\n]*/g, '');
}

describe('counter-hotkeys.lua', () => {
  const source = readFileSync(LUA_PATH, 'utf8');
  const code = stripLuaComments(source);

  it('never calls obs_enum_input_types (or any obs_enum_*_types sibling): unusable from obslua', () => {
    expect(source).not.toContain('obs_enum_input_types(');
    expect(code).not.toMatch(/obs_enum_\w+_types\d*\s*\(/);
  });

  it('still carries the locked bridge contract tokens in code', () => {
    expect(BRIDGE_CHANNEL_INPUT).toBe('LiveCounterCommandChannel');
    expect(BRIDGE_SETTINGS_KEY).toBe('text');
    expect(code).toContain(`local CHANNEL_NAME = "${BRIDGE_CHANNEL_INPUT}"`);
    expect(code).toContain(`obs.obs_data_set_string(settings, "${BRIDGE_SETTINGS_KEY}", json)`);
  });

  it('resolves the channel input kind through obs_get_latest_input_type_id (single string in, string or nil out)', () => {
    expect(code).toMatch(/obs\.obs_get_latest_input_type_id\b/);
  });

  // T2: the suggested keys (Ctrl+Option on a Mac, Ctrl+Alt on Windows, with
  // = - Z P H). Each hotkey id is pinned to its saved-settings key and its
  // OBS key name, in one DEFAULT_KEYS row.
  describe('default keys (T2)', () => {
    const DEFAULTS = [
      { id: 'lc_inc', setting: 'lc_inc_hotkey', key: 'OBS_KEY_EQUAL' },
      { id: 'lc_dec', setting: 'lc_dec_hotkey', key: 'OBS_KEY_MINUS' },
      { id: 'lc_undo', setting: 'lc_undo_hotkey', key: 'OBS_KEY_Z' },
      { id: 'lc_pause_resume', setting: 'lc_pause_resume_hotkey', key: 'OBS_KEY_P' },
      { id: 'lc_show_hide', setting: 'lc_show_hide_hotkey', key: 'OBS_KEY_H' },
    ];

    it('pins each hotkey id to its setting and key name', () => {
      for (const d of DEFAULTS) {
        expect(code).toContain(`{ id = "${d.id}", setting = "${d.setting}", key = "${d.key}" }`);
        // The same id is registered with OBS and the same setting is saved.
        expect(code).toContain(`obs.obs_hotkey_register_frontend("${d.id}"`);
        expect(code).toContain(`obs.obs_data_set_array(settings, "${d.setting}"`);
      }
      expect(code.match(/\{ id = "lc_\w+", setting = "lc_\w+_hotkey", key = "OBS_KEY_\w+" \}/g)).toHaveLength(5);
    });

    it('sets control and alt on every default binding', () => {
      expect(code).toContain('obs.obs_data_set_bool(binding, "control", true)');
      expect(code).toContain('obs.obs_data_set_bool(binding, "alt", true)');
      expect(code).not.toMatch(/obs_data_set_bool\(binding, "(shift|command)"/);
    });

    it('applies a default only when the collection has no saved value (a cleared key stays cleared)', () => {
      expect(code).toContain('if not obs.obs_data_has_user_value(settings, entry.setting) then');
      // An empty-array test would bring a cleared key back on every launch.
      // (T8: the hello's key report counts the +1 array, which is fine; the
      // rule is about the defaults, so it is checked there.)
      const defaults = code.slice(code.indexOf('local function apply_default_keys('), code.indexOf('function script_description('));
      expect(defaults).not.toMatch(/obs_data_array_count/);
    });

    it('applies the defaults after the saved bindings load, and logs the count', () => {
      const lastSavedLoad = code.lastIndexOf('obs.obs_hotkey_load(hotkey_ids.lc_show_hide, show_hide_array)');
      const defaultsCall = code.indexOf('.. apply_default_keys(settings) ..');
      expect(lastSavedLoad).toBeGreaterThan(-1);
      expect(defaultsCall).toBeGreaterThan(lastSavedLoad);
      expect(code).toContain('print("Live Counter: default keys applied to " .. apply_default_keys(settings) .. " of 5")');
    });

    it('says in the header that the keys come pre-set', () => {
      const header = source.slice(source.indexOf('HOW TO INSTALL'), source.indexOf('FALLBACK NOTE'));
      expect(header).toContain('The five keys come pre-set');
    });
  });
  // T8 (R1 Q3): at startup the script loads before the collection's saved
  // sources, so creating the channel in script_load made OBS rename the saved
  // one to "LiveCounterCommandChannel 2". The lookup now waits for the
  // collection. The channel stays a public source: obs-websocket never
  // reports private sources, so the dock would stop hearing the keys.
  describe('command channel waits for the scene collection (T8)', () => {
    const fn = (name: string): string => {
      const start = code.indexOf(`local function ${name}(`);
      expect(start).toBeGreaterThan(-1);
      const end = code.indexOf('\nend\n', start);
      return code.slice(start, end);
    };

    it('ensure_channel does nothing until the collection is ready', () => {
      const body = fn('ensure_channel');
      const guard = body.indexOf('if not collection_ready then return end');
      expect(guard).toBeGreaterThan(-1);
      expect(guard).toBeLessThan(body.indexOf('obs_get_source_by_name'));
      expect(code).toContain('local collection_ready = false');
    });

    it('script_load no longer creates the channel itself; it listens for the frontend events', () => {
      const load = code.slice(code.indexOf('function script_load('), code.indexOf('function script_save('));
      expect(load).not.toMatch(/\bensure_channel\(\)/);
      expect(load).toContain('obs.obs_frontend_add_event_callback(on_frontend_event)');
      expect(load).toContain('if obs_has_current_scene() then');
      const events = fn('on_frontend_event');
      expect(events).toContain('OBS_FRONTEND_EVENT_FINISHED_LOADING');
      expect(events).toContain('OBS_FRONTEND_EVENT_SCENE_COLLECTION_CHANGED');
      expect(events).toContain('OBS_FRONTEND_EVENT_SCENE_COLLECTION_CHANGING');
    });

    it('never makes the channel private (obs-websocket would not see it)', () => {
      expect(code).not.toContain('obs_source_create_private');
    });

    it('removes only its own numbered leftovers', () => {
      const body = fn('remove_numbered_copies');
      expect(body).toContain('obs.obs_get_source_by_name(CHANNEL_NAME .. " " .. n)');
      expect(body).toContain('obs.obs_source_remove(copy)');
      expect(body).toContain('obs.obs_source_release(copy)');
    });
  });
  // T8: the hello reports the key bound to +1 for the dock's key hint.
  describe('hello reports the +1 key (T8)', () => {
    it('sends the first saved lc_inc binding, or null when cleared', () => {
      expect(code).toContain('obs.obs_hotkey_save(hotkey_ids.lc_inc)');
      expect(code).toContain(`send("hello", ',"keys":{"inc":' .. inc_binding_json() .. '}')`);
      expect(code).toMatch(/local out = "null"/);
    });

    it('declares every local function before the first use (Lua locals are not hoisted)', () => {
      const declared = new Map<string, number>();
      for (const m of code.matchAll(/local function (\w+)\(/g)) declared.set(m[1]!, m.index!);
      for (const [name, at] of declared) {
        const firstCall = code.search(new RegExp(`(?<!function )\\b${name}\\(`));
        if (firstCall === -1) continue; // passed as a value, never called by name
        expect(firstCall, `${name} is used before it is declared`).toBeGreaterThan(at);
      }
    });
  });
});
