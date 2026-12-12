// Reads NWB files (HDF5) straight from DANDI inside a Web Worker: Allen Visual
// Coding / Visual Behavior / OpenScope, Steinmetz 2019 and IBL layouts.
//
// h5wasm opens each remote file as a "lazy file": every read the HDF5
// library makes becomes an HTTP range request for a 1 MB block. Only the
// pieces that are read get downloaded.
//
// Messages: {id, op, args} -> {id, ok, result | error}

self.importScripts(new URL(`../../vendor/h5wasm/h5wasm.js${self.location.search}`, self.location).href);

// S3 serves byte ranges, but the Accept-Ranges header is hidden from the
// browser unless the bucket exposes it; without it the whole file would load.
const origHeader = XMLHttpRequest.prototype.getResponseHeader;
XMLHttpRequest.prototype.getResponseHeader = function (name) {
  const v = origHeader.call(this, name);
  if (v == null && String(name).toLowerCase() === "accept-ranges") return "bytes";
  return v;
};
// A request that never answers would freeze this worker for good: give each one
// a time limit (allowed for synchronous requests in workers), so the read fails
// and the page can retry with a fresh worker.
let REQUEST_TIMEOUT_MS = 90000; // tests set a shorter one (open {timeoutMs})
const origOpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function (method, url, async = true, ...rest) {
  origOpen.call(this, method, url, async, ...rest);
  try { this.timeout = REQUEST_TIMEOUT_MS; } catch { /* not allowed here */ }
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

// try a request that failed or ran out of time again (3 tries), instead of failing the read
function retried(fn) {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (e) { console.warn(`[nwb-worker] try ${i} failed: ${e.message}`); if (i >= 3) throw e; }
  }
}

// Every piece of the file is fetched with retries. When downloading long stretches
// (ahead > 1) the file is read front to back: fetch 8 MB per request instead of
// 1 MB, so far fewer round trips are spent waiting.
function prepareLazy(name, url, ahead) {
  const lazy = FS.lookupPath(`/remote/${name}`).node.contents;
  if (!lazy || typeof retried(() => lazy.length) !== "number" || !lazy.chunkSize) return; // reads the size (one HEAD request)
  const size = lazy.chunkSize, length = lazy.length, base = lazy.getter;
  if (size >= length) return;
  const g = (n) => retried(() => base(n));
  const pieces = Math.max(1, ahead);
  lazy.getter = (n) => {
    if (pieces > 1 && lazy.chunks[n] === undefined) {
      let last = n;
      while (last + 1 < n + pieces && (last + 1) * size < length && lazy.chunks[last + 1] === undefined) last++;
      if (last > n) {
        const from = n * size, to = Math.min((last + 1) * size, length) - 1;
        let xhr = null;
        try {
          xhr = retried(() => {
            const x = new XMLHttpRequest();
            x.open("GET", url, false);
            x.setRequestHeader("Range", `bytes=${from}-${to}`);
            x.responseType = "arraybuffer";
            x.send(null);
            return x;
          });
        } catch { xhr = null; } // the 1 MB request below gets its own tries
        if (xhr && xhr.status >= 200 && xhr.status < 300 && xhr.response && xhr.response.byteLength === to - from + 1) {
          const all = new Uint8Array(xhr.response);
          for (let k = n; k <= last; k++) lazy.chunks[k] = all.subarray((k - n) * size, Math.min((k - n + 1) * size, all.length));
        }
      }
    }
    return g(n);
  };
}

async function openFile(key, url, { ahead = 0 } = {}) {
  if (files.has(key)) return files.get(key);
  if (!FS) {
    FS = (await h5wasm.ready).FS;
    try { FS.mkdir("/remote"); } catch { /* exists */ }
  }
  const name = `f${counter++}.nwb`;
  if (url.startsWith("blob:") || url.startsWith("data:")) throw new Error("unsupported url");
  FS.createLazyFile("/remote", name, url, true, false);
  prepareLazy(name, url, ahead);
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

// last part of a group's path ("/processing/behavior/lick_times" -> "lick_times")
const nameOf = (g) => String(g?.path || g?.name || "").split("/").pop();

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

function toBool(v) {
  return Array.from(v || [], (x) => x === true || x === 1 || x === "True" || x === "true" || (typeof x === "number" && x > 0) || (typeof x === "bigint" && x > 0n));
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

// Samples per second of a series. Some files store the sampling period (seconds per
// sample) in the "rate" field (e.g. Steinmetz 2019: 2500 Hz saved as 0.0004): if the
// rate would make the recording last longer than three days, it is a period.
function seriesRate(g, n) {
  const st = g.get("starting_time");
  let rate = num(st?.attrs?.rate?.value ?? 1);
  if (!(rate > 0)) rate = 1;
  if (n / rate > 3 * 86400 && n * rate < 3 * 86400) rate = 1 / rate;
  return rate;
}

function seriesTimes(g, n) {
  if (g.keys().includes("timestamps")) {
    const ts = g.get("timestamps");
    const v = toF64(values(ts));
    // [index, time] pairs: keep the times
    if (ts.shape?.length === 2 && ts.shape[1] === 2) return Float64Array.from({ length: v.length / 2 }, (_, i) => v[2 * i + 1]);
    return v;
  }
  const st = g.get("starting_time");
  const start = num(values(st)[0]);
  const rate = seriesRate(g, n);
  const t = new Float64Array(n);
  for (let i = 0; i < n; i++) t[i] = start + i / rate;
  return t;
}

// ------------------------------------------------------------------ other labs' layouts

// Which channel each neuron sits on. Allen: peak_channel_id. Otherwise: the probe
// of the neuron's electrodes plus its depth along the probe (cluster_depths), or
// a peak_channel index into the electrode table.
function unitChannels(u, ch, nUnits, f) {
  const direct = column(u, "peak_channel_id");
  if (direct) return toF64(direct);
  const ids = ch.ids, probe = ch.probe_ids, vert = ch.vertical;
  const out = new Float64Array(nUnits).fill(-1);
  const maxEl = column(u, "max_electrode"); // IBL: row of the electrodes table
  if (maxEl) {
    const r = toF64(maxEl);
    for (let k = 0; k < nUnits; k++) if (r[k] >= 0 && r[k] < ids.length) out[k] = ids[r[k]];
    return out;
  }
  // which probe each unit is on: its electrode group (an HDF5 object reference), else
  // the probe of its first electrode
  let unitProbe = null;
  if (u.keys().includes("electrode_group") && f?.dereference) {
    try {
      const groupProbe = new Map(ch.group_names.map((g, i) => [g, probe[i]]));
      const refs = u.get("electrode_group").value;
      const cache = new Map();
      unitProbe = Float64Array.from({ length: nUnits }, (_, k) => {
        const r = refs[k];
        const key = r?.ref_data ? Array.from(r.ref_data).join(",") : String(k);
        if (!cache.has(key)) cache.set(key, groupProbe.get(nameOf(f.dereference(r))) ?? -1);
        return cache.get(key);
      });
      if (unitProbe.every((x) => x < 0)) unitProbe = null;
    } catch { unitProbe = null; }
  }
  if (!unitProbe && u.keys().includes("electrodes") && u.keys().includes("electrodes_index")) {
    const reg = toF64(values(u.get("electrodes"))), ri = toF64(values(u.get("electrodes_index")));
    unitProbe = Float64Array.from({ length: nUnits }, (_, k) => {
      const a = k === 0 ? 0 : ri[k - 1];
      return a < ri[k] ? probe[reg[a]] ?? -1 : -1;
    });
  }
  const depthCol = column(u, "cluster_depths") || column(u, "depth") || column(u, "depths");
  const peakCol = column(u, "peak_channel") || column(u, "peak_channel_index");
  const d = depthCol ? toF64(depthCol) : null, pk = peakCol ? toF64(peakCol) : null;
  if (unitProbe) {
    const rows = new Map(); // probe -> its rows in table order
    for (let i = 0; i < ids.length; i++) { if (!rows.has(probe[i])) rows.set(probe[i], []); rows.get(probe[i]).push(i); }
    const hasVert = vert.some(Number.isFinite);
    for (let k = 0; k < nUnits; k++) {
      const mine = rows.get(unitProbe[k]);
      if (!mine) continue;
      // peak channel read as a row of the whole table or of this probe, from 0 or from 1
      const cands = [];
      if (pk && Number.isFinite(pk[k])) {
        for (const i of [pk[k] - 1, pk[k]]) if (i >= 0 && i < ids.length && probe[i] === unitProbe[k]) cands.push(i);
        for (const j of [pk[k] - 1, pk[k]]) if (j >= 0 && j < mine.length) cands.push(mine[j]);
      }
      let best = -1;
      if (d && hasVert && Number.isFinite(d[k])) {
        // the reading that agrees with the unit's depth; else the nearest channel by depth
        let bd = Infinity;
        for (const i of cands) { const e = Math.abs(vert[i] - d[k]); if (e < bd) { bd = e; best = i; } }
        if (!(bd <= 60)) {
          best = -1; bd = Infinity;
          for (const i of mine) { if (!Number.isFinite(vert[i])) continue; const e = Math.abs(vert[i] - d[k]); if (e < bd) { bd = e; best = i; } }
        }
      } else if (cands.length) best = cands[0];
      if (best >= 0) out[k] = ids[best];
    }
    return out;
  }
  if (pk) {
    const oneBased = Math.max(...pk) >= ids.length; // MATLAB-made files count from 1
    for (let k = 0; k < nUnits; k++) { const i = pk[k] - (oneBased ? 1 : 0); if (i >= 0 && i < ids.length) out[k] = ids[i]; }
  }
  return out;
}

// good / not good from a lab's own label, when there is one
function unitQuality(u, nUnits) {
  const phy = column(u, "phy_annotations");
  if (phy) return Array.from(toF64(phy), (x) => x >= 2);
  const ibl = column(u, "ibl_quality_score"); // IBL: 1 = passes all three quality metrics
  if (ibl) return Array.from(toF64(ibl), (x) => x >= 0.999);
  const lab = column(u, "quality") || column(u, "label") || column(u, "decoder_label");
  if (lab) return toStrings(lab).map((x) => /good|sua|single/i.test(x));
  return null;
}

// running speed from a wheel position (mm, cm, m or radians of a 3.1 cm wheel) when there is no treadmill speed
function wheelSpeed(f) {
  const g = findSeries(get(f, "acquisition"), 0, (s) => /wheel/i.test(nameOf(s)) && s.keys().includes("data"))
    || findSeries(get(f, "processing"), 0, (s) => /wheel/i.test(nameOf(s)) && /pos/i.test(nameOf(s)) && s.keys().includes("data"));
  if (!g) return null;
  const dataDs = g.get("data");
  const pos = toF64(values(dataDs));
  if (pos.length < 10) return null;
  const t = seriesTimes(g, pos.length);
  if (t.length !== pos.length || !(t[t.length - 1] - t[0] < 3 * 86400)) return null; // times make no sense: no speed
  const unit = String(dataDs.attrs?.unit?.value ?? "mm").toLowerCase();
  // raw values times "conversion" give the unit (Steinmetz: encoder ticks x 0.135 = mm)
  const conv = num(dataDs.attrs?.conversion?.value ?? 1) || 1;
  const toCm = conv * (unit.startsWith("rad") ? 3.1 : unit.startsWith("mm") ? 0.1 : unit.startsWith("cm") ? 1 : unit.startsWith("m") ? 100 : 0.1);
  // speed at 20 Hz from position changes over 0.1 s
  const out = { t: [], v: [] };
  let j = 0;
  for (let tt = t[0] + 0.05; tt < t[t.length - 1] - 0.05; tt += 0.05) {
    while (j < t.length - 1 && t[j] < tt - 0.05) j++;
    let k = j;
    while (k < t.length - 1 && t[k] < tt + 0.05) k++;
    const dt = t[k] - t[j];
    out.t.push(tt); out.v.push(dt > 0 ? (pos[k] - pos[j]) * toCm / dt : 0);
  }
  return { t: Float64Array.from(out.t), v: Float64Array.from(out.v) };
}

function pupilByName(f) {
  const g = findSeries(get(f, "processing"), 0, (s) => /pupil.*diam.*smooth/i.test(nameOf(s)) && s.keys().includes("data"))
    || findSeries(get(f, "processing"), 0, (s) => /pupil|eye_area|eye.?diam/i.test(nameOf(s)) && s.keys().includes("data"))
    || findSeries(get(f, "acquisition"), 0, (s) => /pupil|eye_area/i.test(nameOf(s)) && s.keys().includes("data"));
  if (!g) return null;
  const raw = toF64(values(g.get("data")));
  const t = seriesTimes(g, raw.length);
  if (raw.length !== t.length) return null;
  const area = /area/i.test(nameOf(g));
  return { t, d: area ? raw.map((x) => 2 * Math.sqrt(Math.max(0, x) / Math.PI)) : raw };
}

// left/right contrast task (Steinmetz 2019, IBL) and its passive parts, as tables of
// {table, starts, stops, cols: {contrast_left, contrast_right, choice, feedback}}.
// choice: +1 left, -1 right, 0 none; feedback: +1 rewarded, -1 not.
function contrastTables(f) {
  const out = [];
  const tr = get(f, "intervals/trials");
  if (isGroup(tr)) {
    const col = (...names) => { for (const n of names) { const c = column(tr, n); if (c) return c; } return null; };
    const onset = col("visual_stimulus_time", "stimOn_times", "stim_on_time", "gabor_stimulus_onset_time");
    let L = col("visual_stimulus_left_contrast", "contrastLeft", "contrast_left");
    let R = col("visual_stimulus_right_contrast", "contrastRight", "contrast_right");
    L = L ? toF64(L) : null; R = R ? toF64(R) : null;
    const gc = col("gabor_stimulus_contrast"), gs = col("gabor_stimulus_side");
    if (!L && !R && gc && gs) { // IBL: one contrast in percent and its side
      const c = toF64(gc), side = toStrings(gs);
      L = c.map((x, i) => (side[i] === "left" ? x / 100 : 0));
      R = c.map((x, i) => (side[i] === "right" ? x / 100 : 0));
    }
    if (onset && (L || R)) {
      const st = toF64(onset);
      const end = toF64(col("response_time", "choice_registration_time", "feedback_time", "gabor_stimulus_offset_time", "stop_time") || []);
      let choice = col("response_choice", "choice");
      choice = choice ? toF64(choice) : null;
      const wc = col("mouse_wheel_choice");
      if (!choice && wc) choice = Float64Array.from(toStrings(wc), (x) => (x === "clockwise" ? 1 : x === "counter_clockwise" ? -1 : 0));
      let fb = col("feedback_type", "feedbackType");
      fb = fb ? toF64(fb) : null;
      const rw = col("is_mouse_rewarded");
      if (!fb && rw) fb = Float64Array.from(toBool(rw), (x) => (x ? 1 : -1));
      const ok = [...st.keys()].filter((i) => Number.isFinite(st[i]));
      const pick = (a) => (a ? ok.map((i) => a[i]) : null);
      // whole trials and the block they belong to, for naming the parts of the session
      const ts = col("start_time"), te = col("stop_time");
      const tS = ts ? toF64(ts) : null, tE = te ? toF64(te) : null;
      const pl = col("probability_left");
      const pL = pl ? toF64(pl) : null;
      const ibl = !!gc;
      const blockName = (i) => {
        if (!pL || !Number.isFinite(pL[i])) return "";
        const v = pL[i];
        return Math.abs(v - 0.5) < 0.01 ? " · 50/50 block" : v > 0.5 ? ` · left ${Math.round(v * 100)}% block` : ` · right ${Math.round((1 - v) * 100)}% block`;
      };
      const epochs = {
        epoch_starts: ok.map((i) => (tS && Number.isFinite(tS[i]) ? tS[i] : st[i])),
        epoch_stops: ok.map((i) => (tE && Number.isFinite(tE[i]) ? tE[i] : Number.isFinite(end[i]) ? end[i] : st[i] + 1)),
        epoch_names: ok.map((i) => `${ibl ? "wheel task" : "wheel task (two screens)"}${blockName(i)}`),
      };
      out.push({
        ...epochs,
        table: "task", starts: ok.map((i) => st[i]),
        stops: ok.map((i) => (Number.isFinite(end[i]) && end[i] > st[i] ? end[i] : st[i] + 1)),
        cols: {
          contrast_left: pick(L) || ok.map(() => 0), contrast_right: pick(R) || ok.map(() => 0),
          choice: pick(choice), feedback: pick(fb),
        },
      });
    }
  }
  // Steinmetz passive replay
  const pl = get(f, "stimulus/presentation/passive_left_contrast"), pr = get(f, "stimulus/presentation/passive_right_contrast");
  if (isGroup(pl) && isGroup(pr) && pl.keys().includes("timestamps")) {
    const t = Array.from(toF64(values(pl.get("timestamps"))));
    out.push({ table: "passive", starts: t, stops: t.map((x) => x + 0.5),
      cols: { contrast_left: Array.from(toF64(values(pl.get("data")))), contrast_right: Array.from(toF64(values(pr.get("data")))) } });
  }
  // IBL passive Gabor patches (position in degrees: < 0 left, > 0 right)
  const gt = get(f, "processing/passive_protocol/gabor_table");
  if (isGroup(gt) && gt.keys().includes("start_time")) {
    const st = Array.from(toF64(column(gt, "start_time"))), sp = Array.from(toF64(column(gt, "stop_time") || st.map((x) => x + 0.3)));
    const pos = toF64(column(gt, "position") || new Array(st.length).fill(0)), c = toF64(column(gt, "contrast") || new Array(st.length).fill(1));
    const cc = (x) => (x > 1 ? x / 100 : x);
    out.push({ table: "passive", starts: st, stops: sp,
      cols: { contrast_left: st.map((_, i) => (pos[i] < 0 ? cc(c[i]) : 0)), contrast_right: st.map((_, i) => (pos[i] > 0 ? cc(c[i]) : 0)) } });
  }
  return out;
}

const contrastName = (L, R) => `left ${Math.round((L || 0) * 100)}% · right ${Math.round((R || 0) * 100)}%`;

// stimulus tables for the timeline (names only)
function taskStimuli(f) {
  const out = contrastTables(f).map((t) => ({
    epoch_starts: t.epoch_starts, epoch_stops: t.epoch_stops,
    epoch_names: t.epoch_names || (t.table === "passive" ? t.starts.map(() => "passive replay") : null),
    table: t.table, starts: Float64Array.from(t.starts), stops: Float64Array.from(t.stops),
    names: t.starts.map((_, i) => contrastName(t.cols.contrast_left[i], t.cols.contrast_right[i])),
    change: null, omitted: null,
  }));
  // IBL: passive tones / valve clicks / noise, and the spontaneous period
  const rp = get(f, "processing/passive_protocol/passive_task_replay");
  if (isGroup(rp) && rp.keys().includes("start_time")) {
    const st = toF64(column(rp, "start_time")), sp = toF64(column(rp, "stop_time") || st.map((x) => x + 0.1));
    const ty = toStrings(column(rp, "stim_type") || new Array(st.length).fill("replay"));
    out.push({ table: "passive", starts: st, stops: sp, names: ty.map((x) => `passive ${x}`), epoch_names: ty.map(() => "passive replay"), change: null, omitted: null });
  }
  const pi = get(f, "processing/passive_protocol/passive_intervals");
  if (isGroup(pi) && pi.keys().includes("start_time")) {
    const st = toF64(column(pi, "start_time")), sp = toF64(column(pi, "stop_time")), nm = toStrings(column(pi, "protocol_name") || []);
    const k = [...st.keys()].filter((i) => /spont/i.test(nm[i] || ""));
    if (k.length) out.push({ table: "spontaneous", starts: Float64Array.from(k, (i) => st[i]), stops: Float64Array.from(k, (i) => sp[i]), names: k.map(() => "spontaneous"), change: null, omitted: null });
  }
  return out;
}

// LFP stored inside the session file (one series per probe, or one for all):
// [{path, probes: [probe ids]}]
function lfpSeriesInFile(f, ch) {
  const found = [];
  const seen = new Set();
  const visit = (g, depth) => {
    if (!isGroup(g) || depth > 4) return;
    for (const k of g.keys()) {
      const s = get(g, k);
      if (!isGroup(s)) continue;
      const keys = s.keys();
      if (keys.includes("data") && keys.includes("electrodes")) {
        const d = s.get("data");
        if (!d.shape || d.shape.length !== 2) continue;
        const rate = keys.includes("starting_time") ? seriesRate(s, d.shape[0]) : NaN;
        const name = `${k} ${s.attrs?.description?.value ?? ""}`;
        if (!(rate <= 5000 || /lfp|local field/i.test(name))) continue; // skip 30 kHz raw data
        if (seen.has(s.path)) continue;
        seen.add(s.path);
        const reg = toF64(values(s.get("electrodes")));
        const probes = [...new Set(Array.from(reg, (r) => ch.probe_ids[r]).filter((x) => x != null && x >= 0))];
        found.push({ path: s.path, probes });
      } else visit(s, depth + 1);
    }
  };
  visit(get(f, "acquisition"), 0);
  visit(get(f, "processing"), 0);
  return found;
}

// block means down to at most maxHz (scaled by k)
function decimateMean(t, v, k, maxHz) {
  const n = Math.min(t.length, v.length);
  const span = n > 1 ? t[n - 1] - t[0] : 0;
  const step = span > 0 ? Math.max(1, Math.floor(n / (span * maxHz))) : 1;
  const m = Math.ceil(n / step), ot = new Float64Array(m), ov = new Float64Array(m);
  for (let j = 0; j < m; j++) {
    const a = j * step, b = Math.min(n, a + step);
    let sv = 0, c = 0;
    for (let i = a; i < b; i++) if (Number.isFinite(v[i])) { sv += v[i]; c++; }
    ot[j] = (t[a] + t[b - 1]) / 2; ov[j] = c ? (sv / c) * k : NaN;
  }
  return { t: ot, v: ov };
}

// IBL files keep Allen acronyms (and CCF positions) in an anatomical localization
// table that points at electrode rows; use them for the areas
function ccfAcronyms(f, ch) {
  let tb = null;
  const look = (g, depth) => {
    if (tb || !isGroup(g) || depth > 3) return;
    for (const k of g.keys()) {
      const s = get(g, k);
      if (!isGroup(s)) continue;
      if (/ccf/i.test(k) && s.keys().includes("brain_region") && s.keys().includes("localized_entity")) { tb = s; return; }
      look(s, depth + 1);
    }
  };
  look(get(f, "general"), 0);
  if (!tb) return;
  const rows = toF64(column(tb, "localized_entity")), reg = toStrings(column(tb, "brain_region"));
  const n = ch.ids.length;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], a = reg[i];
    if (!(r >= 0 && r < n) || !a) continue;
    ch.areas[r] = /out-of-atlas|^void$/i.test(a) ? "" : a;
  }
}

// ------------------------------------------------------------------ session file
function readSession(f) {
  const out = { warnings: [] };
  // optional parts (behaviour, stimuli): a problem there is noted, not fatal
  const soft = (part, fn, fallback = null) => {
    try { return fn(); } catch (e) { out.warnings.push(`${part}: ${e?.message || e}`); return fallback; }
  };
  try { readCore(f, out); } catch (e) { throw new Error(`reading ${out._part || "the session"}: ${e?.message || e}`); }
  delete out._part;
  readBehaviour(f, out, soft);
  return out;
}

function readCore(f, out) {
  out._part = "session info";
  out.description = String(values(get(f, "session_description"))?.[0] ?? "");
  out.start_time = String(values(get(f, "session_start_time"))?.[0] ?? "");

  // channels
  out._part = "channels";
  const el = get(f, "general/extracellular_ephys/electrodes");
  const ids = toF64(column(el, "id"));
  const n = ids.length;
  const pick = (...names) => { for (const nm of names) { const c = column(el, nm); if (c) return c; } return null; };
  // first column (of several possible names) that holds real numbers: Allen uses
  // x/y/z for atlas positions, other labs ccf_ap/ccf_dv/ccf_lr (x/y/z then NaN)
  const pickNum = (...names) => {
    for (const nm of names) {
      const c = column(el, nm);
      if (!c || c.length !== n) continue;
      const v = toF64(c);
      if (v.some((x) => Number.isFinite(x) && x > 0)) return v;
    }
    return new Float64Array(n).fill(NaN);
  };
  const groupNames = toStrings(pick("group_name") || new Array(n).fill(""));
  // probes: Allen numbers them (probe_id); otherwise use the electrode group name
  let probeIds = pick("probe_id") ? toF64(pick("probe_id")) : null;
  if (!probeIds || probeIds.every((x) => !Number.isFinite(x) || x < 0)) {
    const order = [...new Set(groupNames)];
    probeIds = Float64Array.from(groupNames, (g) => order.indexOf(g));
  }
  // position along the shank (µm from the tip)
  let vertical = pick("probe_vertical_position") ? toF64(pick("probe_vertical_position")) : null;
  if (!vertical || vertical.every((x) => !Number.isFinite(x))) {
    const sp = pick("site_position", "rel_y");
    vertical = new Float64Array(n).fill(NaN);
    if (sp && sp.length === 2 * n) for (let i = 0; i < n; i++) vertical[i] = num(sp[2 * i + 1]);
    else if (sp && sp.length === n) for (let i = 0; i < n; i++) vertical[i] = num(sp[i]);
  }
  out.channels = {
    ids: Array.from(ids),
    probe_ids: Array.from(probeIds),
    ap: Array.from(pickNum("x", "anterior_posterior_ccf_coordinate", "ccf_ap", "ap")),
    dv: Array.from(pickNum("y", "dorsal_ventral_ccf_coordinate", "ccf_dv", "dv")),
    lr: Array.from(pickNum("z", "left_right_ccf_coordinate", "ccf_lr", "lr", "ml")),
    areas: toStrings(pick("location", "structure_acronym", "ecephys_structure_acronym", "brain_area") || new Array(n).fill("")).map((a) => (a === "None" || a === "nan" ? "" : a)),
    vertical: Array.from(vertical),
    group_names: groupNames,
  };
  ccfAcronyms(f, out.channels);

  // units (metadata only; spike times are downloaded separately)
  out._part = "units";
  const u = get(f, "units");
  if (isGroup(u) && u.keys().includes("spike_times")) {
    const idx = toF64(column(u, "spike_times_index"));
    out.units = {
      ids: Array.from(toF64(column(u, "id"))),
      peak_channel_id: Array.from(unitChannels(u, out.channels, idx.length, f)),
      isi_violations: Array.from(toF64(column(u, "isi_violations") || new Array(idx.length).fill(NaN))),
      presence_ratio: Array.from(toF64(column(u, "presence_ratio") || new Array(idx.length).fill(NaN))),
      amplitude_cutoff: Array.from(toF64(column(u, "amplitude_cutoff") || new Array(idx.length).fill(NaN))),
      spike_index: Array.from(idx),
      spike_total: u.get("spike_times").shape[0],
      good_flag: unitQuality(u, idx.length),
    };
  } else {
    out.units = null;
  }
}

function readBehaviour(f, out, soft) {
  // running speed
  out.running = soft("running speed", () => readRunning(f));
  out.pupil = soft("pupil", () => readPupil(f));
  soft("licks and rewards", () => readEvents(f, out));
  const pres = soft("stimulus tables", () => readPresentations(f), []);
  for (const t of soft("task trials", () => taskStimuli(f), [])) pres.push(t);
  out.lfp_series = soft("LFP in the session file", () => lfpSeriesInFile(f, out.channels), []);
  out.stimulus = pres.map((p) => ({
    table: p.table,
    epoch_names: p.epoch_names || null, epoch_starts: p.epoch_starts || null, epoch_stops: p.epoch_stops || null,
    starts: p.starts, stops: p.stops, names: p.names,
    is_change: p.change ? Array.from(p.change, (x) => !!num(x) && String(x) !== "False" && String(x) !== "0") : null,
    omitted: p.omitted ? Array.from(p.omitted, (x) => !!num(x) && String(x) !== "False" && String(x) !== "0") : null,
  }));
}

function readRunning(f) {
  const wv = get(f, "processing/wheel/WheelVelocitySmoothed") || findSeries(get(f, "processing/wheel"), 0, (g) => /velocity/i.test(nameOf(g)) && g.keys().includes("data"));
  if (isGroup(wv)) {
    const raw = toF64(values(wv.get("data")));
    const t = seriesTimes(wv, raw.length);
    const unit = String(wv.get("data").attrs?.unit?.value ?? "rad/s");
    const toCm = /rad/i.test(unit) ? 3.1 : /mm/i.test(unit) ? 0.1 : /^m/i.test(unit) ? 100 : 1;
    return decimateMean(t, raw, toCm, 100);
  }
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
  if (!run) run = wheelSpeed(f);
  return run;
}

function readPupil(f) {
  let pupil = null;
  const eye = get(f, "acquisition/EyeTracking/pupil_tracking") || findSeries(get(f, "acquisition/EyeTracking"), 0, (g) => /pupil/i.test(nameOf(g)));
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
  if (!pupil) pupil = pupilByName(f);
  return pupil;
}

function readEvents(f, out) {
  const lickG = get(f, "processing/licking/licks");
  out.licks = isGroup(lickG) && lickG.keys().includes("timestamps") ? toF64(values(lickG.get("timestamps"))) : null;
  const rewG = get(f, "processing/rewards/autorewarded") || get(f, "processing/rewards/volume");
  out.rewards = isGroup(rewG) && rewG.keys().includes("timestamps") ? toF64(values(rewG.get("timestamps"))) : null;
  if (!out.licks) {
    // any group named like licks that has timestamps (IBL stores them as events without data)
    let lk = null;
    const look = (g, depth) => {
      if (lk || !isGroup(g) || depth > 3) return;
      for (const k of g.keys()) {
        const s = get(g, k);
        if (!isGroup(s)) continue;
        if (/lick/i.test(k) && s.keys().includes("timestamps")) { lk = s; return; }
        look(s, depth + 1);
      }
    };
    look(get(f, "processing"), 0);
    if (lk) out.licks = toF64(values(lk.get("timestamps")));
  }
  const trials = get(f, "intervals/trials");
  if (!out.rewards && isGroup(trials) && trials.keys().includes("feedback_time")) {
    const ft = toF64(column(trials, "feedback_time"));
    const rw = column(trials, "is_mouse_rewarded");
    const fy = rw ? toBool(rw).map((x) => (x ? 1 : -1)) : toF64(column(trials, "feedback_type") || new Array(ft.length).fill(1));
    out.rewards = ft.filter((x, i) => Number.isFinite(x) && fy[i] > 0);
  }
}

// stimulus presentations from every interval table
function readPresentations(f) {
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
      const active = column(tb, "active");
      const epoch_names = active ? toBool(active).map((a) => `${label}${a ? " · task" : " · passive replay"}`) : null;
      pres.push({ table: label, starts, stops, names, change, omitted, epoch_names });
    }
  }
  return pres;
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

const lfpPaths = new Map(); // key -> path of the LFP series inside the file (session files)

function lfpInfo(key) {
  if (lfpCache.has(key)) return lfpCache.get(key);
  const f = files.get(key);
  const g = lfpPaths.has(key) ? get(f, lfpPaths.get(key)) : findSeries(get(f, "acquisition"), 0, (s) => {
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
    rate = st?.attrs?.rate ? seriesRate(g, n) : 1250;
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
  async open({ key, url, series = null, ahead = 0, timeoutMs = 0 }) {
    if (timeoutMs > 0) REQUEST_TIMEOUT_MS = timeoutMs;
    await openFile(key, url, { ahead });
    if (series) { lfpPaths.set(key, series); lfpCache.delete(key); }
    return { ok: true };
  },
  session({ key }) { return readSession(files.get(key)); },
  stimulus({ key }) {
    const f = files.get(key);
    let templates = {};
    try { templates = readTemplates(f); } catch { /* none */ }
    return { tables: [...readStimulusDetails(f), ...contrastTables(f)], templates };
  },
  lfpInfo({ key }) {
    const L = lfpInfo(key);
    // the stretch of time the file covers
    if (L.span == null) {
      L.span = L.ts && L.n ? [num(L.ts.slice([[0, 1]])[0]), num(L.ts.slice([[L.n - 1, L.n]])[0])]
        : [L.start, L.start + Math.max(0, L.n - 1) / L.rate];
    }
    return { n: L.n, nch: L.nch, ids: Array.from(L.ids), fs: L.rateGuess, span: L.span };
  },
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
