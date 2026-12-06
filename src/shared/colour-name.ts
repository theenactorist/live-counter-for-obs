// T8 V4: a plain colour word for Setup's Look summary ("Lower third, gold,
// medium"), never a hex code or a font name. The operator only needs to
// recognise the colour they picked, so the buckets are broad.
export function colourName(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return 'custom';
  const n = parseInt(m[1]!, 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (s < 0.15 || d < 0.08) {
    if (l > 0.85) return 'white';
    if (l < 0.2) return 'black';
    return 'grey';
  }
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (l < 0.12) return 'black';
  if (l > 0.93) return 'white';
  if (h < 15 || h >= 345) return 'red';
  if (h < 35) return 'orange';
  if (h < 52) return 'gold';
  if (h < 68) return 'yellow';
  if (h < 170) return 'green';
  if (h < 200) return 'teal';
  if (h < 255) return 'blue';
  if (h < 290) return 'purple';
  return 'pink';
}

/** "small", "medium" or "large" against a look's own default number size. */
export function sizeWord(sizePx: number, defaultPx: number): string {
  const ratio = sizePx / defaultPx;
  if (ratio < 0.8) return 'small';
  if (ratio > 1.25) return 'large';
  return 'medium';
}
