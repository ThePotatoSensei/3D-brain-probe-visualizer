// Reads Allen NWB files (HDF5) straight from DANDI inside a Web Worker.
//
// h5wasm opens each remote file as a "lazy file": every read the HDF5
// library makes becomes an HTTP range request for a 1 MB block. Only the
// pieces that are read get downloaded.
//
// Messages: {id, op, args} -> {id, ok, result | error}

self.importScripts(new URL("../../vendor/h5wasm/h5wasm.js", self.location).href);

// S3 serves byte ranges, but the Accept-Ranges header is hidden from the
// browser unless the bucket exposes it; without it the whole file would load.
const origHeader = XMLHttpRequest.prototype.getResponseHeader;
XMLHttpRequest.prototype.getResponseHeader = function (name) {
  const v = origHeader.call(this, name);
  if (v == null && String(name).toLowerCase() === "accept-ranges") return "bytes";
  return v;
};
let bytesRead = 0;
const origSend = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.send = function (...a) {
  const out = origSend.apply(this, a);
  try { const r = this.response; if (r) bytesRead += r.byteLength ?? r.length ?? 0; } catch { /* ignore */ }
  return out;
};

let FS = null;
const files = new Map(); // key -> h5wasm.File
const names = new Map(); // key -> file name under /remote
let counter = 0;

async function openFile(key, url) {
  if (files.has(key)) return files.get(key);
  if (!FS) {
    FS = (await h5wasm.ready).FS;
    try { FS.mkdir("/remote"); } catch { /* exists */ }
  }
  const name = `f${counter++}.nwb`;
  if (url.startsWith("blob:") || url.startsWith("data:")) throw new Error("unsupported url");
  FS.createLazyFile("/remote", name, url, true, false);
  const f = new h5wasm.File(`/remote/${name}`, "r");
  files.set(key, f);
  names.set(key, name);
  return f;
}

// The lazy file keeps every 1 MB piece it fetched. Streaming LFP for a long
// time would fill memory, so keep the most recently used pieces only.
const MAX_PIECES = 96, KEEP_PIECES = 64;
function trimCache(key) {
  const name = names.get(key);
  if (!name) return;
  let lazy;
  try { lazy = FS.lookupPath(`/remote/${name}`).node.contents; } catch { return; }
  if (!lazy || !lazy.chunks || typeof lazy.getter !== "function") return;
  if (!lazy._used) {
    // remember when each piece was last read
    lazy._used = []; lazy._tick = 0;
    const g = lazy.getter;
    lazy.getter = (n) => { lazy._used[n] = ++lazy._tick; return g(n); };
  }
  const have = [];
  lazy.chunks.forEach((c, n) => { if (c !== undefined) have.push(n); });
  if (have.length <= MAX_PIECES) return;
  have.sort((a, b) => (lazy._used[a] || 0) - (lazy._used[b] || 0));
  for (const n of have.slice(0, have.length - KEEP_PIECES)) delete lazy.chunks[n];
}

// ------------------------------------------------------------------ helpers
const num = (x) => (typeof x === "bigint" ? Number(x) : x);

function get(f, path) {
  try { return f.get(path) || null; } catch { return null; }
}

function isGroup(o) { return o && typeof o.keys === "function"; }

function values(ds) {
  if (!ds) return null;
  const v = ds.value;
  if (v == null) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "bigint") return [v];
  return v;
}

function toF64(v) {
  if (!v) return new Float64Array(0);
  const out = new Float64Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = num(v[i]);
  return out;
}

function toStrings(v) {
  if (!v) return [];
  return Array.from(v, (s) => (s == null ? "" : String(s)));
}

function column(table, name) {
  return isGroup(table) && table.keys().includes(name) ? values(table.get(name)) : null;
}

// first index i in [a, b) with ds[i] >= t, reading single values (cached 1 MB blocks)
function lowerBound(ds, a, b, t) {
  let lo = a, hi = b;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (num(ds.slice([[mid, mid + 1]])[0]) < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// Index of the first timestamp >= t in a nearly uniform time series. Guesses the
// position from the sampling rate and reads a small window around it, so a jump
// costs one or two small reads instead of ~24 scattered ones (each can be a
// separate request to the archive).
function seekTime(L, t) {
  const n = L.n;
  if (!L.t0s) { L.t0s = num(L.ts.slice([[0, 1]])[0]); L.t1s = num(L.ts.slice([[n - 1, n]])[0]); }
  if (t <= L.t0s) return 0;
  if (t > L.t1s) return n;
  let guess = Math.round(((t - L.t0s) / (L.t1s - L.t0s)) * (n - 1));
  const W = 2048;
  for (let iter = 0; iter < 6; iter++) {
    const a = Math.max(0, guess - W), b = Math.min(n, guess + W);
    const win = toF64(L.ts.slice([[a, b]]));
    if (win[0] < t && win[win.length - 1] >= t) {
      let lo = 0, hi = win.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (win[m] < t) lo = m + 1; else hi = m; }
      return a + lo;
    }
    if (a === 0 && win[0] >= t) return 0;
    if (b === n && win[win.length - 1] < t) return n;
    // outside the window: re-guess from the local rate
    const rate = (win.length - 1) / Math.max(1e-9, win[win.length - 1] - win[0]);
    guess = win[0] >= t ? a - Math.ceil((win[0] - t) * rate) : b + Math.ceil((t - win[win.length - 1]) * rate);
    guess = Math.max(0, Math.min(n - 1, guess));
  }
  return lowerBound(L.ts, 0, n, t);
}

function findSeries(group, depth = 0, test = () => true) {
  if (!isGroup(group) || depth > 3) return null;
  const keys = group.keys();
  if (keys.includes("data") && (keys.includes("timestamps") || keys.includes("starting_time")) && test(group)) return group;
  for (const k of keys) {
    const hit = findSeries(get(group, k), depth + 1, test);
    if (hit) return hit;
  }
  return null;
}

function seriesTimes(g, n) {
  if (g.keys().includes("timestamps")) return toF64(values(g.get("timestamps")));
  const st = g.get("starting_time");
  const start = num(values(st)[0]);
  const rate = num(st.attrs?.rate?.value ?? 1);
  const t = new Float64Array(n);
  for (let i = 0; i < n; i++) t[i] = start + i / rate;
  return t;
}

// ------------------------------------------------------------------ session file
function readSession(f) {
  const out = {};
  out.description = String(values(get(f, "session_description"))?.[0] ?? "");
  out.start_time = String(values(get(f, "session_start_time"))?.[0] ?? "");

  // channels
  const el = get(f, "general/extracellular_ephys/electrodes");
  const ids = toF64(column(el, "id"));
  const n = ids.length;
  const pick = (...names) => { for (const nm of names) { const c = column(el, nm); if (c) return c; } return null; };
  out.channels = {
    ids: Array.from(ids),
    probe_ids: Array.from(toF64(pick("probe_id") || new Array(n).fill(-1))),
    ap: Array.from(toF64(pick("x", "anterior_posterior_ccf_coordinate") || new Array(n).fill(NaN))),
    dv: Array.from(toF64(pick("y", "dorsal_ventral_ccf_coordinate") || new Array(n).fill(NaN))),
    lr: Array.from(toF64(pick("z", "left_right_ccf_coordinate") || new Array(n).fill(NaN))),
    areas: toStrings(pick("location", "structure_acronym", "ecephys_structure_acronym") || new Array(n).fill("")).map((a) => (a === "None" || a === "nan" ? "" : a)),
    vertical: Array.from(toF64(pick("probe_vertical_position") || new Array(n).fill(NaN))),
    group_names: toStrings(pick("group_name") || new Array(n).fill("")),
  };

  // units (metadata only; spike times are downloaded separately)
  const u = get(f, "units");
  if (isGroup(u) && u.keys().includes("spike_times")) {
    const idx = toF64(column(u, "spike_times_index"));
    out.units = {
      ids: Array.from(toF64(column(u, "id"))),
      peak_channel_id: Array.from(toF64(column(u, "peak_channel_id") || new Array(idx.length).fill(-1))),
      isi_violations: Array.from(toF64(column(u, "isi_violations") || new Array(idx.length).fill(NaN))),
      presence_ratio: Array.from(toF64(column(u, "presence_ratio") || new Array(idx.length).fill(NaN))),
      amplitude_cutoff: Array.from(toF64(column(u, "amplitude_cutoff") || new Array(idx.length).fill(NaN))),
      spike_index: Array.from(idx),
      spike_total: u.get("spike_times").shape[0],
    };
  } else {
    out.units = null;
  }

  // running speed
  const runMod = get(f, "processing/running");
  let run = null;
  if (isGroup(runMod)) {
    const keys = runMod.keys();
    const name = keys.find((k) => k === "speed") || keys.find((k) => /speed/i.test(k)) || keys[0];
    const g = name ? get(runMod, name) : null;
    if (isGroup(g) && g.keys().includes("data")) {
      const v = toF64(values(g.get("data")));
      run = { t: seriesTimes(g, v.length), v };
    }
  }
  out.running = run;

  // pupil
  let pupil = null;
  const eye = get(f, "acquisition/EyeTracking/pupil_tracking") || findSeries(get(f, "acquisition/EyeTracking"), 0, (g) => /pupil/i.test(g.name || ""));
  if (isGroup(eye)) {
    const k = eye.keys();
    const t = k.includes("timestamps") ? toF64(values(eye.get("timestamps"))) : null;
    let d = null;
    if (k.includes("width") && k.includes("height")) {
      const w = toF64(values(eye.get("width"))), hh = toF64(values(eye.get("height")));
      d = new Float64Array(w.length);
      for (let i = 0; i < w.length; i++) d[i] = (w[i] + hh[i]) / 2;
    } else if (k.includes("area")) {
      const a = toF64(values(eye.get("area")));
      d = a.map((x) => 2 * Math.sqrt(Math.max(0, x) / Math.PI));
    }
    const blink = get(f, "acquisition/EyeTracking/likely_blink");
    if (d && blink && isGroup(blink) && blink.keys().includes("data")) {
      const b = values(blink.get("data"));
      for (let i = 0; i < Math.min(b.length, d.length); i++) if (num(b[i])) d[i] = NaN;
    }
    if (t && d) pupil = { t, d };
  }
  out.pupil = pupil;

  // task events
  const lickG = get(f, "processing/licking/licks");
  out.licks = isGroup(lickG) && lickG.keys().includes("timestamps") ? toF64(values(lickG.get("timestamps"))) : null;
  const rewG = get(f, "processing/rewards/autorewarded") || get(f, "processing/rewards/volume");
  out.rewards = isGroup(rewG) && rewG.keys().includes("timestamps") ? toF64(values(rewG.get("timestamps"))) : null;

  // stimulus presentations from every interval table
  const iv = get(f, "intervals");
  const pres = [];
  if (isGroup(iv)) {
    for (const name of iv.keys()) {
      if (/^(trials|invalid_times|epochs)$/i.test(name)) continue;
      const tb = get(iv, name);
      if (!isGroup(tb) || !tb.keys().includes("start_time")) continue;
      const starts = toF64(column(tb, "start_time"));
      const stops = toF64(column(tb, "stop_time") || column(tb, "end_time"));
      const label = name.replace(/_presentations$/, "");
      const names = toStrings(column(tb, "image_name") || column(tb, "stimulus_name") || new Array(starts.length).fill(label));
      const change = column(tb, "is_change");
      const omitted = column(tb, "omitted");
      pres.push({ table: label, starts, stops, names, change, omitted });
    }
  }
  out.stimulus = pres.map((p) => ({
    table: p.table,
    starts: p.starts, stops: p.stops, names: p.names,
    is_change: p.change ? Array.from(p.change, (x) => !!num(x) && String(x) !== "False" && String(x) !== "0") : null,
    omitted: p.omitted ? Array.from(p.omitted, (x) => !!num(x) && String(x) !== "False" && String(x) !== "0") : null,
  }));
  return out;
}

// ------------------------------------------------------------------ stimulus details
// What each presentation looked like: grating angle, spatial/temporal frequency,
// phase, contrast, position, size, flash colour, image or movie frame.
const STIM_COLS = ["orientation", "spatial_frequency", "temporal_frequency", "phase", "contrast", "color",
  "x_position", "y_position", "size", "frame", "image_name", "stimulus_name", "image_index", "pos"];

function firstNumber(v) {
  if (v == null) return NaN;
  if (typeof v === "number" || typeof v === "bigint") return Number(v);
  const m = String(v).match(/-?\d+(\.\d+)?(e-?\d+)?/i);
  return m ? Number(m[0]) : NaN;
}

function readStimulusDetails(f) {
  const iv = get(f, "intervals");
  const out = [];
  if (!isGroup(iv)) return out;
  for (const name of iv.keys()) {
    if (/^(trials|invalid_times|epochs)$/i.test(name)) continue;
    const tb = get(iv, name);
    if (!isGroup(tb) || !tb.keys().includes("start_time")) continue;
    const t = { table: name.replace(/_presentations$/, ""), starts: Array.from(toF64(column(tb, "start_time"))),
      stops: Array.from(toF64(column(tb, "stop_time") || column(tb, "end_time") || [])), cols: {} };
    for (const c of STIM_COLS) {
      const v = column(tb, c);
      if (!v) continue;
      if (c === "pos") {
        // some tables keep the position as one "[x, y]" column
        const xy = toStrings(v).map((sv) => (String(sv).match(/-?\d+(\.\d+)?/g) || []).map(Number));
        if (!t.cols.x_position) t.cols.x_position = xy.map((a) => (a.length > 1 ? a[0] : NaN));
        if (!t.cols.y_position) t.cols.y_position = xy.map((a) => (a.length > 1 ? a[1] : NaN));
        continue;
      }
      t.cols[c] = c === "image_name" || c === "stimulus_name" ? toStrings(v) : Array.from(v, firstNumber);
    }
    // position under another name: x/y columns or one "[x, y]" column
    if (!t.cols.x_position || !t.cols.y_position) {
      for (const name of tb.keys()) {
        const low = name.toLowerCase();
        if (!/pos|center|centre|location/.test(low) || /_index$/.test(low)) continue;
        const v = column(tb, name);
        if (!v) continue;
        const strs = toStrings(v);
        const nums = strs.map((sv) => (String(sv).match(/-?\d+(\.\d+)?(e-?\d+)?/gi) || []).map(Number));
        if (/(^|[_ ])x([_ ]|$)|_x$|^x_|pos_?x|x_?pos/.test(low)) { if (!t.cols.x_position) t.cols.x_position = nums.map((a) => a[0] ?? NaN); }
        else if (/(^|[_ ])y([_ ]|$)|_y$|^y_|pos_?y|y_?pos/.test(low)) { if (!t.cols.y_position) t.cols.y_position = nums.map((a) => a[0] ?? NaN); }
        else if (nums.some((a) => a.length >= 2)) {
          if (!t.cols.x_position) t.cols.x_position = nums.map((a) => a[0] ?? NaN);
          if (!t.cols.y_position) t.cols.y_position = nums.map((a) => a[1] ?? NaN);
        }
      }
    }
    t.columns = tb.keys(); // kept for diagnostics
    out.push(t);
  }
  return out;
}

// stimulus images stored in the file (stimulus/templates), as small greyscale pictures
function readTemplates(f, maxW = 240) {
  const g = get(f, "stimulus/templates");
  const out = {};
  if (!isGroup(g)) return out;
  for (const name of g.keys()) {
    const s = get(g, name);
    const d = isGroup(s) ? (s.keys().includes("data") ? s.get("data") : null) : s;
    if (!d || !d.shape || d.shape.length < 2 || d.shape.length > 3) continue;
    const [n, hgt, w] = d.shape.length === 3 ? d.shape : [1, ...d.shape];
    if (n > 200) continue; // movies: too big to fetch here
    const step = Math.max(1, Math.ceil(w / maxW));
    const W = Math.floor(w / step), H = Math.floor(hgt / step);
    let names = null;
    try { if (isGroup(s) && s.keys().includes("control_description")) names = toStrings(values(s.get("control_description"))); } catch { /* none */ }
    if (!names && isGroup(s)) try { const k = s.attrs?.control_description?.value; if (k) names = [].concat(k).map(String); } catch { /* none */ }
    const images = [];
    for (let i = 0; i < n; i++) {
      const raw = d.shape.length === 3 ? d.slice([[i, i + 1], [], []]) : d.value;
      const px = new Uint8ClampedArray(W * H);
      let lo = Infinity, hi = -Infinity;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const v = num(raw[(y * step) * w + x * step]); if (v < lo) lo = v; if (v > hi) hi = v; }
      const sc = hi > lo ? 255 / (hi - lo) : 1;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) px[y * W + x] = (num(raw[(y * step) * w + x * step]) - lo) * sc;
      images.push({ name: names?.[i] ?? String(i), w: W, h: H, px: Array.from(px) });
    }
    out[name] = images;
  }
  return out;
}

// ------------------------------------------------------------------ LFP file
const lfpCache = new Map(); // key -> {data, ts, ids, n, nch, conv, rateGuess}

function lfpInfo(key) {
  if (lfpCache.has(key)) return lfpCache.get(key);
  const f = files.get(key);
  const g = findSeries(get(f, "acquisition"), 0, (s) => {
    const d = s.get("data");
    return d && d.shape && d.shape.length === 2;
  });
  if (!g) throw new Error("No LFP series in this file");
  const data = g.get("data");
  const [n, nch] = data.shape;
  const tableIds = toF64(values(get(f, "general/extracellular_ephys/electrodes/id")));
  let ids = tableIds;
  if (g.keys().includes("electrodes")) {
    const region = toF64(values(g.get("electrodes")));
    if (region.length === nch) ids = Float64Array.from(region, (r) => tableIds[r] ?? r);
  }
  if (ids.length !== nch) ids = Float64Array.from({ length: nch }, (_, i) => tableIds[i] ?? i);
  const ts = g.keys().includes("timestamps") ? g.get("timestamps") : null;
  let start = 0, rate = 1250;
  if (!ts) {
    const st = g.get("starting_time");
    start = num(values(st)[0]);
    rate = num(st.attrs?.rate?.value ?? 1250);
  }
  const conv = num(data.attrs?.conversion?.value ?? 1) || 1;
  let rateGuess = rate;
  if (ts && n > 2) {
    const a = num(ts.slice([[0, 1]])[0]), b = num(ts.slice([[Math.min(n - 1, 1000), Math.min(n, 1001)]])[0]);
    rateGuess = Math.min(n - 1, 1000) / (b - a);
  }
  const info = { data, ts, ids, n, nch, conv, start, rate, rateGuess };
  lfpCache.set(key, info);
  return info;
}

function readLfp(key, t0, t1) {
  const L = lfpInfo(key);
  let i0, i1;
  if (L.ts) {
    i0 = seekTime(L, t0);
    i1 = Math.max(i0, seekTime(L, t1));
  } else {
    i0 = Math.max(0, Math.floor((t0 - L.start) * L.rate));
    i1 = Math.min(L.n, Math.ceil((t1 - L.start) * L.rate));
  }
  const len = Math.max(0, i1 - i0);
  const t = new Float64Array(len);
  const data = new Float32Array(len * L.nch);
  if (len) {
    if (L.ts) t.set(toF64(L.ts.slice([[i0, i1]])));
    else for (let i = 0; i < len; i++) t[i] = L.start + (i0 + i) / L.rate;
    const raw = L.data.slice([[i0, i1], []]);
    const block = ArrayBuffer.isView(raw) && !(raw instanceof BigInt64Array) ? raw : Float64Array.from(raw, num);
    // time-major in the file -> channel-major for the page
    const nch = L.nch, conv = L.conv;
    for (let i = 0; i < len; i++) {
      const row = i * nch;
      for (let c = 0; c < nch; c++) data[c * len + i] = block[row + c] * conv;
    }
  }
  return { t, data, nch: L.nch, ids: Float64Array.from(L.ids), fs: L.rateGuess };
}

// ------------------------------------------------------------------ ops
const ops = {
  async open({ key, url }) { await openFile(key, url); return { ok: true }; },
  close({ key }) { const f = files.get(key); if (f) { try { f.close(); } catch { /* ignore */ } files.delete(key); names.delete(key); lfpCache.delete(key); } return true; },
  session({ key }) { return readSession(files.get(key)); },
  stimulus({ key }) {
    const f = files.get(key);
    let templates = {};
    try { templates = readTemplates(f); } catch { /* none */ }
    return { tables: readStimulusDetails(f), templates };
  },
  lfpInfo({ key }) { const L = lfpInfo(key); return { n: L.n, nch: L.nch, ids: Array.from(L.ids), fs: L.rateGuess }; },
  lfp({ key, t0, t1 }) { const r = readLfp(key, t0, t1); trimCache(key); return r; },
  spikes({ key, start, stop }) {
    const st = files.get(key).get("units/spike_times");
    const v = st.slice([[start, stop]]);
    const out = new Float64Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = num(v[i]);
    trimCache(key);
    return out;
  },
  bytes() { return bytesRead; },
};

function transferables(r) {
  const list = [];
  const visit = (x) => {
    if (!x || typeof x !== "object") return;
    if (ArrayBuffer.isView(x)) { list.push(x.buffer); return; }
    for (const v of Object.values(x)) visit(v);
  };
  visit(r);
  return [...new Set(list)];
}

self.onmessage = async ({ data: { id, op, args } }) => {
  try {
    if (!ops[op]) throw new Error(`unknown op ${op}`);
    const result = await ops[op](args || {});
    self.postMessage({ id, ok: true, result }, transferables(result));
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e && e.message || e) });
  }
};
