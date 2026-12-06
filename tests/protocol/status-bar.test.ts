// T8: the Live tab's status bar mapping (src/dock/status-bar.ts).
import { describe, it, expect } from 'vitest';
import { barFrom } from '../../src/dock/status-bar';
import type { ChipState } from '../../src/dock/live-status';

const base = { hasSession: true, offline: false, chip: 'live' as ChipState, overlayVisible: true };

describe('barFrom', () => {
  it('no count beats everything, even offline', () => {
    expect(barFrom({ ...base, hasSession: false, offline: true }).title).toBe('NO COUNT RUNNING');
    expect(barFrom({ ...base, hasSession: false }).action).toBeNull();
  });

  it('offline beats the chip, with Try now', () => {
    const v = barFrom({ ...base, offline: true });
    expect(v).toMatchObject({ kind: 'not-connected', title: 'NOT CONNECTED', action: 'try-now', actionLabel: 'Try now' });
  });

  it('maps each chip state to the boards', () => {
    expect(barFrom(base)).toMatchObject({ title: 'ON AIR', text: 'Viewers can see the counter', actionLabel: 'Hide' });
    expect(barFrom({ ...base, chip: 'showing-preview' })).toMatchObject({ title: 'PREVIEW ONLY', text: 'Shown in Preview, not on air yet', actionLabel: 'Hide' });
    expect(barFrom({ ...base, chip: 'hidden', overlayVisible: false })).toMatchObject({ title: 'HIDDEN', text: 'Viewers can’t see it', actionLabel: 'Show' });
  });

  it('the button follows the session flag, not the chip', () => {
    expect(barFrom({ ...base, chip: 'hidden', overlayVisible: true }).actionLabel).toBe('Hide');
    expect(barFrom({ ...base, chip: 'showing', overlayVisible: false }).actionLabel).toBe('Show');
    expect(barFrom({ ...base, chip: 'unknown', overlayVisible: true }).actionLabel).toBe('Hide');
  });

  it('never uses an em dash', () => {
    const chips: ChipState[] = ['live', 'showing-preview', 'showing', 'hidden', 'unknown'];
    for (const chip of chips) {
      for (const overlayVisible of [true, false]) {
        const v = barFrom({ ...base, chip, overlayVisible });
        expect(v.title + v.text).not.toContain('—');
      }
    }
  });
});
