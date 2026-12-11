// Signal helpers for the browser version (ported from server/brainviz/signal.py).

export const BANDS = {
  none: null, delta: [1, 4], theta: [6, 10], beta: [15, 30], gamma: [30, 80], ripple: [150, 250],
};

export function bandRange(b) {
  if (!b || b === "none") return null;
  if (BANDS[b]) return BANDS[b];
  const [lo, hi] = String(b).split(",").map(Number);
  return [lo, hi];
}

// In-place radix-2 complex FFT (n must be a power of two).
function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI) / len * (inverse ? 1 : -1);
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

const pow2 = (n) => 1 << Math.ceil(Math.log2(Math.max(2, n)));

function gain(f, lo, hi) {
  const wlo = Math.max(0.5, 0.15 * lo), whi = Math.max(1, 0.1 * hi);
  if (f >= lo && f <= hi) return 1;
  if (f >= lo - wlo && f < lo) return 0.5 * (1 - Math.cos(Math.PI * (f - (lo - wlo)) / wlo));
  if (f > hi && f <= hi + whi) return 0.5 * (1 + Math.cos(Math.PI * (f - hi) / whi));
  return 0;
}

// Band-pass one signal (Float32Array/Float64Array) -> Float32Array.
// With envelope=true returns the amplitude envelope of the band instead.
export function bandpass(x, fs, lo, hi, envelope = false) {
  const n = x.length;
  if (n < 4) return Float32Array.from(x);
  hi = Math.min(hi, (fs / 2) * 0.98);
  const N = pow2(n);
  const re = new Float64Array(N), im = new Float64Array(N);
  let mean = 0, cnt = 0;
  for (let i = 0; i < n; i++) if (Number.isFinite(x[i])) { mean += x[i]; cnt++; }
  mean = cnt ? mean / cnt : 0;
  for (let i = 0; i < n; i++) re[i] = Number.isFinite(x[i]) ? x[i] - mean : 0;
  fft(re, im);
  for (let k = 0; k < N; k++) {
    const f = (k <= N / 2 ? k : N - k) * fs / N;
    let g = gain(f, lo, hi);
    // analytic signal: keep positive frequencies only, doubled
    if (envelope) g *= k === 0 || k === N / 2 ? 1 : k < N / 2 ? 2 : 0;
    re[k] *= g; im[k] *= g;
  }
  fft(re, im, true);
  const out = new Float32Array(n);
  if (envelope) for (let i = 0; i < n; i++) out[i] = Math.hypot(re[i], im[i]);
  else for (let i = 0; i < n; i++) out[i] = re[i];
  return out;
}

// min/max per bucket so peaks survive downsampling
export function minmaxDecimate(t, y, buckets) {
  const n = y.length;
  if (n <= 2 * buckets) return { t: Float64Array.from(t), y: Float32Array.from(y) };
  const to = new Float64Array(2 * buckets), yo = new Float32Array(2 * buckets);
  for (let b = 0; b < buckets; b++) {
    const a = Math.floor((b * n) / buckets), e = Math.floor(((b + 1) * n) / buckets);
    let imn = a, imx = a;
    for (let i = a; i < e; i++) { if (y[i] < y[imn]) imn = i; if (y[i] > y[imx]) imx = i; }
    // keep the two extremes in the order they happened, at their real times
    const [i1, i2] = imn <= imx ? [imn, imx] : [imx, imn];
    to[2 * b] = t[i1]; to[2 * b + 1] = t[i2];
    yo[2 * b] = y[i1]; yo[2 * b + 1] = y[i2];
  }
  return { t: to, y: yo };
}

export function lowerBound(arr, t, a = 0, b = arr.length) {
  while (a < b) { const m = (a + b) >> 1; if (arr[m] < t) a = m + 1; else b = m; }
  return a;
}

// mean of y (sampled at sorted t) in each [edges[i], edges[i+1])
export function meanBins(t, y, edges) {
  const out = new Float32Array(edges.length - 1).fill(NaN);
  let i = lowerBound(t, edges[0]);
  for (let b = 0; b < edges.length - 1; b++) {
    let s = 0, c = 0;
    while (i < t.length && t[i] < edges[b + 1]) { if (Number.isFinite(y[i])) { s += y[i]; c++; } i++; }
    if (c) out[b] = s / c;
  }
  return out;
}

export function gaussianSmooth(x, sigmaBins) {
  if (sigmaBins <= 0.3) return x;
  const half = Math.ceil(3 * sigmaBins);
  const k = new Float64Array(2 * half + 1);
  for (let i = -half; i <= half; i++) k[i + half] = Math.exp(-0.5 * (i / sigmaBins) ** 2);
  const n = x.length, out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0, w = 0;
    for (let j = -half; j <= half; j++) {
      const q = i + j;
      if (q < 0 || q >= n) continue;
      s += x[q] * k[j + half]; w += k[j + half];
    }
    out[i] = s / w;
  }
  return out;
}

// tiny seeded PRNG + gaussian, for the demo
export function rng(seed) {
  let s = seed >>> 0 || 1;
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  next.normal = () => { const u = Math.max(1e-12, next()), v = next(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  return next;
}

// Spectrogram of one signal: Hann windows of ~0.4 s, about `cols` columns.
// Power is multiplied by frequency (cancels the 1/f fall-off, so ripples and
// gamma stand out) and returned in dB. -> {t: centre times, f: Hz, db: Float32Array[cols × nf]}
export function spectrogram(t, x, fs, { fmax = 300, cols = 300, t0 = t[0], t1 = t[t.length - 1] } = {}) {
  const N = pow2(Math.round(fs * 0.4));
  const half = N >> 1;
  const nf = Math.min(half, Math.floor((fmax * N) / fs));
  const win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  const a = lowerBound(t, t0), b = lowerBound(t, t1);
  const n = Math.max(1, Math.min(cols, b - a));
  const tc = new Float64Array(n), db = new Float32Array(n * nf);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let c = 0; c < n; c++) {
    const centre = a + Math.round(((c + 0.5) * (b - a)) / n);
    tc[c] = t[Math.min(t.length - 1, centre)];
    let mean = 0, cnt = 0;
    for (let i = 0; i < N; i++) { const j = centre - half + i; if (j >= 0 && j < x.length && Number.isFinite(x[j])) { mean += x[j]; cnt++; } }
    mean = cnt ? mean / cnt : 0;
    for (let i = 0; i < N; i++) {
      const j = centre - half + i;
      re[i] = j >= 0 && j < x.length && Number.isFinite(x[j]) ? (x[j] - mean) * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 1; k <= nf; k++) {
      const f = (k * fs) / N;
      db[c * nf + k - 1] = 10 * Math.log10((re[k] * re[k] + im[k] * im[k]) * f + 1e-30);
    }
  }
  return { t: tc, f: Float32Array.from({ length: nf }, (_, k) => ((k + 1) * fs) / N), db, nf };
}

// Ripple-band (150–250 Hz) amplitude envelope, used for detection and its baseline.
export function rippleEnvelope(x, fs) { return bandpass(x, fs, 150, 250, true); }

// Robust centre and spread of a sample of envelope values (median, MAD × 1.4826).
export function robustStats(values) {
  const v = Float64Array.from(values).sort();
  if (!v.length) return null;
  const med = v[v.length >> 1];
  const dev = v.map((x) => Math.abs(x - med)).sort();
  return { median: med, sd: Math.max(1e-12, dev[dev.length >> 1] * 1.4826), n: v.length };
}

// Sharp-wave ripples (a screen, not a published detector):
//  - ripple-band envelope peaks above median + 5 SD of a baseline taken from
//    longer stretches of the same channel (not only the few seconds on screen);
//    edges where it falls below median + 2 SD; 20–300 ms long
//  - the mouse is still (running speed below `runMax`)
//  - narrowband: ripple-band amplitude clearly above the 300–500 Hz band
//    (spikes add power at all high frequencies)
//  - frequency from zero crossings in a wider 100–300 Hz band, so the filter does
//    not decide the answer (about ±15 Hz for a 40 ms event)
// -> {events: [{start, stop, peak, freq, sd}], rejected: {running, broadband}}
export function detectRipples(t, x, fs, { stats, speedAt = null, runMax = Infinity, peakSd = 5, edgeSd = 2 } = {}) {
  const out = { events: [], rejected: { running: 0, broadband: 0 } };
  if (!stats || x.length < fs * 0.2) return out;
  const env = rippleEnvelope(x, fs);
  const fast = bandpass(x, fs, 300, Math.min(500, fs * 0.45), true);
  const wide = bandpass(x, fs, 100, 300);
  const thr = stats.median + peakSd * stats.sd, edge = stats.median + edgeSd * stats.sd;
  for (let i = 0; i < env.length; i++) {
    if (env[i] < thr) continue;
    let a = i, b = i;
    while (a > 0 && env[a - 1] > edge) a--;
    while (b < env.length - 1 && env[b + 1] > edge) b++;
    i = b;
    const dur = t[b] - t[a];
    if (dur < 0.02 || dur > 0.3) continue;
    let pk = a, sumR = 0, sumF = 0, zc = 0;
    for (let j = a; j <= b; j++) {
      if (env[j] > env[pk]) pk = j;
      sumR += env[j]; sumF += fast[j];
      if (j > a && (wide[j - 1] < 0) !== (wide[j] < 0)) zc++;
    }
    if (sumR < 2 * sumF) { out.rejected.broadband++; continue; }
    if (speedAt && Math.abs(speedAt(t[pk])) > runMax) { out.rejected.running++; continue; }
    const prev = out.events[out.events.length - 1];
    if (prev && t[a] - prev.stop < 0.015) { prev.stop = t[b]; continue; }
    out.events.push({ start: t[a], stop: t[b], peak: t[pk], freq: Math.round(zc / 2 / dur), sd: +((env[pk] - stats.median) / stats.sd).toFixed(1) });
  }
  return out;
}
