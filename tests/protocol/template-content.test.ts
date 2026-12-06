import { describe, expect, it } from 'vitest';
import { lookStackedLabel, substituteLabel } from '../../src/shared/template-content.js';

// T8 part 10: Centre and Corner badge stack the label above a number that
// already shows the count, so the label never shows the count again.
describe('lookStackedLabel (T8 part 10)', () => {
  it('drops {count} and the joiner beside it', () => {
    expect(lookStackedLabel('HALLELUJAH × {count}')).toBe('HALLELUJAH');
    expect(lookStackedLabel('{count} SECONDS')).toBe('SECONDS');
    expect(lookStackedLabel('MINUTE {count}')).toBe('MINUTE');
    expect(lookStackedLabel('Round: {count}')).toBe('Round');
    expect(lookStackedLabel('DAY {count} – PRAISE')).toBe('DAY PRAISE');
  });
  it('leaves a label without {count}, and the letter x, alone', () => {
    expect(lookStackedLabel('HALLELUJAH')).toBe('HALLELUJAH');
    expect(lookStackedLabel('box {count}')).toBe('box');
    expect(lookStackedLabel(null)).toBe('');
    expect(lookStackedLabel('{count}')).toBe('');
  });
  it('styles without a look keep the old rule', () => {
    expect(substituteLabel('HALLELUJAH × {count}', '37')).toBe('HALLELUJAH × 37');
  });
});
