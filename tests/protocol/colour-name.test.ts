import { describe, expect, it } from 'vitest';
import { colourName, sizeWord } from '../../src/shared/colour-name.js';

describe('colourName (T8 V4)', () => {
  it('names the looks\' own colours plainly', () => {
    expect(colourName('#e9b949')).toBe('gold');
    expect(colourName('#ffffff')).toBe('white');
    expect(colourName('#1d1e21')).toBe('black');
    expect(colourName('#cccccc')).toBe('grey');
  });
  it('covers the common picks', () => {
    expect(colourName('#ff0000')).toBe('red');
    expect(colourName('#ff8800')).toBe('orange');
    expect(colourName('#ffee00')).toBe('yellow');
    expect(colourName('#22aa44')).toBe('green');
    expect(colourName('#2266ff')).toBe('blue');
    expect(colourName('#8833cc')).toBe('purple');
    expect(colourName('#ff66aa')).toBe('pink');
    expect(colourName('#11aaaa')).toBe('teal');
  });
  it('anything it cannot read is custom', () => {
    expect(colourName('red')).toBe('custom');
  });
});

describe('sizeWord (T8 V4)', () => {
  it('reads against the look default', () => {
    expect(sizeWord(150, 150)).toBe('medium');
    expect(sizeWord(100, 150)).toBe('small');
    expect(sizeWord(200, 150)).toBe('large');
  });
});
