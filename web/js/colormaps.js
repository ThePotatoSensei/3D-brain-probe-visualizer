// Colour maps as 256-entry lookup tables built from a few anchor colours.

const STOPS = {
  inferno: ["#000004", "#1b0c41", "#4a0c6b", "#781c6d", "#a52c60", "#cf4446", "#ed6925", "#fb9b06", "#f7d13d", "#fcffa4"],
  viridis: ["#440154", "#482878", "#3e4989", "#31688e", "#26828e", "#1f9e89", "#35b779", "#6ece58", "#b5de2b", "#fde725"],
  magma: ["#000004", "#180f3d", "#440f76", "#721f81", "#9e2f7f", "#cd4071", "#f1605d", "#fd9668", "#feca8d", "#fcfdbf"],
  plasma: ["#0d0887", "#46039f", "#7201a8", "#9c179e", "#bd3786", "#d8576b", "#ed7953", "#fb9f3a", "#fdca26", "#f0f921"],
  ice: ["#04050a", "#0b1a3a", "#103a6b", "#13609a", "#1d8bc4", "#3fb4e0", "#7fd6ef", "#c2eefa", "#ffffff"],
  fire: ["#000000", "#3b0000", "#7a0a00", "#b82800", "#e85a00", "#ff8c1a", "#ffbf4d", "#ffe699", "#ffffff"],
};

export const COLORMAP_NAMES = Object.keys(STOPS);

function hex(h) {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const cache = new Map();

export function lut(name) {
  if (cache.has(name)) return cache.get(name);
  const stops = (STOPS[name] || STOPS.inferno).map(hex);
  const out = new Float32Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * (stops.length - 1);
    const a = Math.floor(x), b = Math.min(stops.length - 1, a + 1), f = x - a;
    for (let c = 0; c < 3; c++) out[i * 3 + c] = (stops[a][c] * (1 - f) + stops[b][c] * f) / 255;
  }
  cache.set(name, out);
  return out;
}

export function cssGradient(name) {
  const stops = STOPS[name] || STOPS.inferno;
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

export const PROBE_COLORS = ["#4cc2ff", "#ffb347", "#7ee081", "#ff7aa8", "#b69cff", "#ffe066", "#5ce1e6", "#ff8f6b"];
