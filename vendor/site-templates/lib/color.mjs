// Readable companions for one brand colour. The client picks any colour; text on it, and text in it, must still
// be readable (WCAG AA: 4.5 to 1). Plain numbers, so the result is certain and check.mjs can test it.

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hex = (c) => `#${c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;

/** `share` of colour b (0 to 1) mixed into colour a. */
export const mix = (a, b, share) => {
  const [x, y] = [rgb(a), rgb(b)];
  return hex(x.map((v, i) => v + (y[i] - v) * share));
};

const luminance = (h) => {
  const [r, g, b] = rgb(h).map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** WCAG contrast between two colours, 1 to 21. */
export const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** The colour, darkened only as far as needed to reach `ratio` against `on`. */
const darkenUntil = (color, on, ratio) => {
  for (let i = 0; i <= 50; i++) {
    const c = mix(color, '#000000', i / 50);
    if (contrast(c, on) >= ratio) return c;
  }
  return '#000000';
};

/** Hue in degrees, saturation and lightness 0 to 1. */
const hsl = (h) => {
  const [r, g, b] = rgb(h).map((v) => v / 255);
  const [max, min] = [Math.max(r, g, b), Math.min(r, g, b)];
  const [l, d] = [(max + min) / 2, max - min];
  if (!d) return [0, 0, l];
  const hue = max === r ? (g - b) / d : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(hue * 60 + 360) % 360, d / (1 - Math.abs(2 * l - 1)), l];
};
const fromHsl = (h, s, l) => hex([0, 8, 4].map((n) => { const k = (n + h / 30) % 12; return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))); }));

const WHITE = '#ffffff';
const DARK = '#161616';

/** The colours of a site from its brand colour. The names are the design settings of site.css. */
export function palette(color) {
  let brand = color.toLowerCase();
  // White text when it reads well, else dark; a few mid tones suit neither and go slightly darker.
  let ink = WHITE;
  if (contrast(brand, WHITE) < 4.5) {
    if (contrast(brand, DARK) >= 4.5) ink = DARK;
    else brand = darkenUntil(brand, WHITE, 4.5);
  }
  // White, yellow and pastels need a touch of grey, or the shaded sections would look white too.
  const surfaceAlt = darkenUntil(mix(WHITE, brand, 0.06), WHITE, 1.08);
  const text = darkenUntil(brand, surfaceAlt, 4.5);
  // The bands fill the whole width, so they are a calm, dark shade of the colour, however bright the client's own is;
  // the bright one is for the buttons. Yellow makes mud when it is dark: its bands are near black.
  const light = contrast(brand, WHITE) < 3;
  const [hue, sat, l] = hsl(brand);
  const yellow = light && hue >= 35 && hue <= 110;
  const band = yellow || (light && sat < 0.1) ? mix('#17191a', brand, 0.08) : light ? darkenUntil(fromHsl(hue, Math.min(sat, 0.35), 0.23), brand, 4.6) : darkenUntil(fromHsl(hue, Math.min(sat, 0.62), l), WHITE, 8);
  return {
    brand,
    'brand-ink': ink,
    'brand-text': text,
    'brand-edge': light ? text : brand,
    band,
    cover: mix(band, '#000000', 0.28),
    'band-button': light ? brand : WHITE,
    'surface-alt': surfaceAlt,
  };
}
