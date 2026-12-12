// A session opened in the browser: metadata and behaviour read from the NWB
// session file, spikes from the on-device spike store, LFP from stored blocks or
// streamed from the files. Produces the same shapes as the Python server's API, so the
// viewer works unchanged with either backend.

import { bandpass, bandRange, detectRipples, gaussianSmooth, lowerBound, meanBins, minmaxDecimate, rippleEnvelope, rng, robustStats, spectrogram } from "./signal.js?v=f7913d66e1";

const goodUnit = (isi, pres, amp) =>
  (Number.isFinite(isi) ? isi < 0.5 : true) && (Number.isFinite(pres) ? pres > 0.9 : true) && (Number.isFinite(amp) ? amp < 0.1 : true);

export class BrowserSession {
  // record: {dataset, id, label, info, probes: [{id, name, url}]}
  // services: {lfp(probe, t0, t1) -> {t, data, nch, ids, fs}, knownLfpIds(probe), spikes: SpikeStore}
  constructor(record, services) {
    this.record = record;
    this.dataset = record.dataset;
    this.id = String(record.id);
    this.label = record.label;
    this.description = record.description || record.info?.description || "";
    this.svc = services;
    const info = record.info;

    // ---------------------------------------------------------- channels
    const ch = info.channels;
    const n = ch.ids.length;
    this.ch = {
      ids: ch.ids.map(Number), probe_ids: ch.probe_ids.map(Number),
      ap: ch.ap.map(nanOr), dv: ch.dv.map(nanOr), lr: ch.lr.map(nanOr),
      areas: ch.areas.map((a) => a || ""),
      vertical: (ch.vertical || []).map((v) => (Number.isFinite(+v) ? +v : null)),
    };
    this.chIndex = new Map(this.ch.ids.map((id, i) => [id, i]));
    // position along the probe: 0 = tip (lowest vertical position)
    const depth = new Array(n).fill(0);
    const byProbe = new Map();
    for (let i = 0; i < n; i++) {
      const p = this.ch.probe_ids[i];
      if (!byProbe.has(p)) byProbe.set(p, []);
      byProbe.get(p).push(i);
    }
    for (const idx of byProbe.values()) {
      const key = (i) => (Number.isFinite(ch.vertical?.[i]) ? ch.vertical[i] : -(this.ch.dv[i] ?? 0));
      idx.sort((a, b) => key(a) - key(b)).forEach((i, rank) => { depth[i] = rank; });
    }
    this.ch.depth_index = depth;

    // probes: names from electrode groups when known
    const names = new Map((record.probes || []).map((p) => [Number(p.id), p.name]));
    for (let i = 0; i < n; i++) if (!names.has(this.ch.probe_ids[i]) && ch.group_names?.[i]) names.set(this.ch.probe_ids[i], ch.group_names[i]);
    this.probes = [...byProbe.keys()].map((id) => ({
      id, name: names.get(id) || `probe ${id}`,
      lfp: (record.probes || []).some((p) => Number(p.id) === id && (p.url || p.demo)),
    }));
    this.probeOf = new Map(this.ch.ids.map((id, i) => [id, this.ch.probe_ids[i]]));

    // ---------------------------------------------------------- units
    const u = info.units || { ids: [], peak_channel_id: [], isi_violations: [], presence_ratio: [], amplitude_cutoff: [], spike_index: [], spike_total: 0 };
    this.units = u;
    this.nUnits = u.ids.length;
    this.unitCh = u.peak_channel_id.map((c) => this.chIndex.get(Number(c)) ?? -1);
    this.unitProbe = this.unitCh.map((i) => (i >= 0 ? this.ch.probe_ids[i] : -1));
    this.unitArea = this.unitCh.map((i) => (i >= 0 ? this.ch.areas[i] : ""));
    // the lab's own good/not-good label when there is one, otherwise Allen's quality metrics
    this.good = u.ids.map((_, k) => (u.good_flag ? !!u.good_flag[k] : goodUnit(u.isi_violations[k], u.presence_ratio[k], u.amplitude_cutoff[k])));

    // ---------------------------------------------------------- behaviour
    this.running = info.running ? { t: Float64Array.from(info.running.t), v: Float64Array.from(info.running.v) } : { t: new Float64Array(0), v: new Float64Array(0) };
    this.pupil = info.pupil ? { t: Float64Array.from(info.pupil.t), d: Float64Array.from(info.pupil.d, nanOr) } : null;

    const pres = [];
    const epochs = [];
    for (const tb of info.stimulus || []) {
      const spont = /spontaneous/i.test(tb.table);
      for (let i = 0; i < tb.starts.length; i++) {
        epochs.push({ start: tb.epoch_starts?.[i] ?? tb.starts[i], stop: tb.epoch_stops?.[i] ?? tb.stops[i], name: tb.epoch_names?.[i] || tb.table });
        if (spont || tb.omitted?.[i]) continue;
        pres.push({ s: tb.starts[i], e: Number.isFinite(tb.stops[i]) ? tb.stops[i] : tb.starts[i] + 0.25, n: tb.names[i] || tb.table, c: !!tb.is_change?.[i] });
      }
    }
    pres.sort((a, b) => a.s - b.s);
    epochs.sort((a, b) => a.start - b.start);
    this.stim = {
      starts: Float64Array.from(pres, (p) => p.s), stops: Float64Array.from(pres, (p) => p.e),
      names: pres.map((p) => p.n), is_change: pres.map((p) => p.c),
    };
    this.epochs = [];
    for (const e of epochs) {
      const last = this.epochs[this.epochs.length - 1];
      if (last && last.name === e.name && e.start - last.stop < 5) last.stop = Math.max(last.stop, e.stop);
      else this.epochs.push({ ...e });
    }
    this.events = { stimulus_onsets: this.stim.starts };
    const changes = this.stim.starts.filter((_, i) => this.stim.is_change[i]);
    if (changes.length) this.events.image_changes = changes;
    if (info.licks?.length) this.events.licks = Float64Array.from(info.licks).sort();
    if (info.rewards?.length) this.events.rewards = Float64Array.from(info.rewards).sort();

    const ends = [this.running.t[this.running.t.length - 1] || 0, this.stim.stops[this.stim.stops.length - 1] || 0, info.duration || 0];
    this.duration = Math.max(...ends.filter(Number.isFinite), 1);
    this.readWarnings = info.warnings || [];
    this._weights = null;
  }

  // ---------------------------------------------------------------- meta
  async meta() {
    const ch = this.ch;
    const areas = {};
    for (const a of ch.areas) if (a) areas[a] = (areas[a] || 0) + 1;
    const unitAreas = {};
    this.unitArea.forEach((a, k) => {
      if (!a) return;
      const d = unitAreas[a] || (unitAreas[a] = { all: 0, good: 0 });
      d.all++; if (this.good[k]) d.good++;
    });
    const idx = this.units.spike_index;
    const rates = this.units.ids.map((_, k) => ((idx[k] - (k ? idx[k - 1] : 0)) / this.duration));
    const lfpCh = {};
    for (const p of this.probes) lfpCh[p.id] = p.lfp ? (this.svc.knownLfpIds?.(p.id) || null) : null;
    const nullIfNaN = (v) => (Number.isFinite(v) ? v : null);
    return {
      dataset: this.dataset, session_id: this.id, label: this.label, description: this.description, duration: this.duration,
      probes: this.probes.map((p) => ({ ...p, lfp_channels: lfpCh[p.id] })),
      channels: {
        ids: ch.ids, probe_ids: ch.probe_ids, ap: ch.ap.map(nullIfNaN), dv: ch.dv.map(nullIfNaN), lr: ch.lr.map(nullIfNaN),
        areas: ch.areas, depth_index: ch.depth_index, vertical: ch.vertical,
      },
      units: {
        ids: this.units.ids, channel_ids: this.units.peak_channel_id, probe_ids: this.unitProbe, areas: this.unitArea,
        good: this.good, mean_rate: rates,
        isi_violations: this.units.isi_violations, presence_ratio: this.units.presence_ratio, amplitude_cutoff: this.units.amplitude_cutoff,
      },
      areas, unit_areas: unitAreas, has_pupil: !!this.pupil, pupil_range: this._pupilRange(), running_range: this._runningRange(), read_warnings: this.readWarnings,
      events: Object.fromEntries(Object.entries(this.events).map(([k, v]) => [k, v.length])),
      epochs: this.epochs,
      spikes: await this.svc.spikes.progress(),
    };
  }

  async overview(nPoints = 2000) {
    const D = this.duration;
    const edges = Float64Array.from({ length: nPoints + 1 }, (_, i) => (i * D) / nPoints);
    const t = Float64Array.from({ length: nPoints }, (_, i) => ((i + 0.5) * D) / nPoints);
    const running = meanBins(this.running.t, this.running.v, edges);
    let pop = new Float32Array(nPoints);
    const prog = await this.svc.spikes.progress();
    if (prog.complete) {
      const units = this.units.ids.map((_, k) => k).filter((k) => this.good[k]);
      pop = await this.svc.spikes.overview(units.length ? units : this.units.ids.map((_, k) => k), D, nPoints);
    }
    return { duration: D, t, running, pop_rate: pop, epochs: this.epochs, events: this.events };
  }

  // ---------------------------------------------------------------- traces
  // units recorded on (or right next to) a channel: peak site within `radius` sites on the same probe
  unitsNear(chId, radius = 2, goodOnly = true) {
    const i = this.chIndex.get(chId);
    if (i === undefined) return [];
    const out = [];
    for (let k = 0; k < this.nUnits; k++) {
      const c = this.unitCh[k];
      if (c < 0 || this.ch.probe_ids[c] !== this.ch.probe_ids[i] || (goodOnly && !this.good[k])) continue;
      if (Math.abs(this.ch.depth_index[c] - this.ch.depth_index[i]) <= radius) out.push(k);
    }
    return out;
  }

  // running speed range of the whole session (0.5th to 99.9th percentile, backwards included)
  _runningRange() {
    const v = Array.from(this.running.v).filter(Number.isFinite).sort((a, b) => a - b);
    if (!v.length) return null;
    return [Math.min(0, v[Math.floor(v.length * 0.005)]), Math.max(1, v[Math.min(v.length - 1, Math.floor(v.length * 0.999))])];
  }

  // typical smallest and largest pupil (2nd and 98th percentile), to scale the eye drawing
  _pupilRange() {
    if (!this.pupil) return null;
    const v = Array.from(this.pupil.d).filter(Number.isFinite).sort((a, b) => a - b);
    return v.length ? [v[Math.floor(v.length * 0.02)], v[Math.floor(v.length * 0.98)]] : null;
  }

  // Ripple baseline per LFP channel: envelope values from every 5-s piece seen so
  // far (each piece once), at least 20 s around the first look.
  async _rippleBaseline(pid, chId, near) {
    if (!this._ripBase) this._ripBase = new Map();
    let b = this._ripBase.get(chId);
    if (!b) { b = { seen: new Set(), sample: [], stats: null }; this._ripBase.set(chId, b); }
    if (b.seen.size < 4) {
      const L = await this.svc.lfp(pid, Math.max(0, near - 10), Math.min(this.duration, near + 10));
      this._addBaseline(b, L, chId);
    }
    return b;
  }

  _addBaseline(b, L, chId) {
    const n = L.t.length;
    const j = Array.from(L.ids, Number).indexOf(chId);
    if (j < 0 || n < 100) return;
    const env = rippleEnvelope(L.data.subarray(j * n, (j + 1) * n), L.fs);
    const edge = Math.round(L.fs * 0.1); // filter edges are unreliable
    let added = false;
    for (let i = edge; i < n - edge; i++) {
      const k = Math.floor(L.t[i] / 5);
      if (b.seen.has(k) && !b.fresh?.has(k)) continue;
      (b.fresh ||= new Set()).add(k);
      if (i % 4 === 0) { b.sample.push(env[i]); added = true; }
    }
    for (const k of b.fresh || []) b.seen.add(k);
    b.fresh = null;
    if (b.sample.length > 400000) b.sample = b.sample.filter((_, i) => i % 2 === 0);
    if (added) b.stats = robustStats(b.sample);
  }

  _speedAt(t) {
    const r = this.running;
    if (!r.t.length) return null;
    const i = Math.min(r.t.length - 1, lowerBound(r.t, t));
    return r.v[i];
  }

  async traces({ t0, t1, lfp = [], areas = [], band = "none", width = 1200, good_only = true, spike_channels = "", spike_radius = 2, spectro = "", run_max = 5 }) {
    t0 = Math.max(0, +t0); t1 = Math.min(+t1, this.duration);
    const out = { t0, t1, lfp: [], pop: [], missing: [] };
    const br = bandRange(band);
    const ids = String(lfp || "").split(",").filter(Boolean).map(Number);
    const byProbe = new Map();
    for (const c of ids) {
      const p = this.probeOf.get(c);
      if (p === undefined) continue;
      if (!byProbe.has(p)) byProbe.set(p, []);
      byProbe.get(p).push(c);
    }
    const spec = new Set(String(spectro || "").split(",").filter(Boolean).map(Number));
    out.spectro = [];
    const pad = br || spec.size ? 0.5 : 0;
    // all probes at once: each has its own reader
    const reads = await Promise.all([...byProbe].map(async ([pid, chans]) => {
      const probe = this.probes.find((p) => p.id === pid);
      if (!probe?.lfp) return { pid, chans, probe, err: `No LFP file for ${probe?.name || pid}` };
      try { return { pid, chans, probe, L: await this.svc.lfp(pid, t0 - pad, t1 + pad) }; } catch (e) {
        return { pid, chans, probe, err: `LFP for ${probe.name} could not be read (${e.message})` };
      }
    }));
    for (const { pid, chans, L, err } of reads) {
      if (err) { out.missing.push({ piece: `lfp_${pid}`, message: err, channels: chans, permanent: true }); continue; }
      const n = L.t.length;
      if (!n || !L.nch) {
        const probe = this.probes.find((p) => p.id === pid);
        out.missing.push({ piece: `lfp_${pid}`, message: await this._noLfpMessage(pid, probe?.name || pid, t0, t1), channels: chans, permanent: true });
        continue;
      }
      const col = new Map(Array.from(L.ids, (id, j) => [Number(id), j]));
      for (const c of chans) {
        const j = col.has(c) ? col.get(c) : this._nearestColumn(c, L.ids);
        if (j == null) {
          out.missing.push({ piece: `lfp_${pid}`, message: "No LFP channel on this probe near this one", channels: [c], permanent: true });
          continue;
        }
        let y = L.data.subarray(j * n, (j + 1) * n);
        if (br) y = bandpass(y, L.fs, br[0], br[1]);
        if (spec.has(c)) {
          // time x frequency picture and ripple events, from the raw (unfiltered) signal
          const raw = L.data.subarray(j * n, (j + 1) * n);
          const sg = spectrogram(L.t, raw, L.fs, { t0, t1, cols: Math.min(400, Math.round(width / 3)) });
          const base = await this._rippleBaseline(pid, Number(L.ids[j]), (t0 + t1) / 2);
          this._addBaseline(base, L, Number(L.ids[j]));
          const det = detectRipples(L.t, raw, L.fs, { stats: base.stats, speedAt: this.running.t.length ? (x) => this._speedAt(x) : null, runMax: +run_max });
          out.spectro.push({
            channel_id: c, t: sg.t, f: sg.f, db: sg.db,
            ripples: det.events.filter((r) => r.peak >= t0 && r.peak <= t1), rejected: det.rejected,
            baseline_s: base.seen.size * 5,
          });
        }
        const a = lowerBound(L.t, t0), b = lowerBound(L.t, t1 + 1e-9);
        const tt = L.t.subarray(a, b);
        const yy = new Float32Array(b - a);
        for (let i = a; i < b; i++) yy[i - a] = y[i] * 1e3; // mV
        const d = minmaxDecimate(tt, yy, Math.max(100, Math.round(width)));
        out.lfp.push({ channel_id: c, probe_id: pid, source_channel_id: Number(L.ids[j]), t: d.t, y: d.y });
      }
    }

    const areaList = String(areas || "").split(",").filter(Boolean);
    if (areaList.length) {
      const dt = 0.005, sigma = 0.01, nPad = Math.ceil((4 * sigma) / dt);
      const a0 = t0 - nPad * dt, nBins = Math.ceil((t1 - t0) / dt) + 2 * nPad;
      for (const area of areaList) {
        const sel = this.unitArea.map((a, k) => (a === area && (this.good[k] || !good_only) ? k : -1)).filter((k) => k >= 0);
        if (!sel.length) continue;
        const counts = await this.svc.spikes.bin(sel, a0, dt, nBins);
        const sum = new Float32Array(nBins);
        let used = 0;
        for (let r = 0; r < sel.length; r++) {
          if (Number.isNaN(counts[r * nBins])) continue;
          used++;
          for (let j = 0; j < nBins; j++) sum[j] += counts[r * nBins + j];
        }
        if (!used) { out.pop.push({ area, n_units: sel.length, loading: true, t: new Float64Array(0), y: new Float32Array(0) }); continue; }
        for (let j = 0; j < nBins; j++) sum[j] = sum[j] / used / dt;
        const sm = gaussianSmooth(sum, sigma / dt);
        const tc = [], yc = [];
        for (let j = 0; j < nBins; j++) { const tt = a0 + (j + 0.5) * dt; if (tt >= t0 && tt <= t1) { tc.push(tt); yc.push(sm[j]); } }
        out.pop.push({ area, n_units: used, of_units: sel.length, t: Float64Array.from(tc), y: Float32Array.from(yc) });
      }
    }

    // spikes of the neurons on each requested channel
    out.channel_spikes = [];
    for (const c of String(spike_channels || "").split(",").filter(Boolean).map(Number)) {
      const ks = this.unitsNear(c, +spike_radius, good_only === true || good_only === "true");
      const r = await this.svc.spikes.times(ks, t0, t1);
      out.channel_spikes.push({
        channel_id: c, unit_ids: ks.map((k) => this.units.ids[k]), offsets: r.offsets, times: r.times,
        loading: ks.length > 0 && Array.from(r.ready).some((x) => !x),
      });
    }

    out.running = sliceSeries(this.running.t, this.running.v, t0 - 0.1, t1 + 0.1);
    if (this.pupil) out.pupil = sliceSeries(this.pupil.t, this.pupil.d, t0 - 0.1, t1 + 0.1);
    const s = this.stim;
    const a = Math.max(0, lowerBound(s.stops, t0) - 1), b = lowerBound(s.starts, t1 + 1e-9);
    const idx = [];
    for (let i = a; i < b; i++) if (s.stops[i] >= t0 && s.starts[i] <= t1) idx.push(i);
    out.stimulus = {
      starts: Float64Array.from(idx, (i) => s.starts[i]), stops: Float64Array.from(idx, (i) => s.stops[i]),
      names: idx.map((i) => s.names[i]), is_change: idx.map((i) => s.is_change[i]),
    };
    out.events = {};
    for (const [k, v] of Object.entries(this.events)) {
      if (k === "stimulus_onsets") continue;
      out.events[k] = v.slice(lowerBound(v, t0), lowerBound(v, t1 + 1e-9));
    }
    out.spikes = await this.svc.spikes.progress();
    return out;
  }

  // why a probe's LFP has nothing in [t0, t1]: outside the file's time span, or a gap in it
  async _noLfpMessage(pid, name, t0, t1) {
    let span = null;
    try { span = await this.svc.lfpSpan?.(pid); } catch { /* unknown */ }
    if (!span) return `No LFP from ${name} at this time`;
    const fmt = (x) => { const m = Math.floor(x / 60), sec = x - m * 60; return `${m}:${sec.toFixed(0).padStart(2, "0")}`; };
    if (t1 < span[0] || t0 > span[1]) return `No LFP from ${name} at this time: its LFP file covers ${fmt(span[0])} to ${fmt(span[1])} of the session`;
    return `No LFP from ${name} here: its LFP file has a gap at this time (it covers ${fmt(span[0])} to ${fmt(span[1])} with interruptions)`;
  }

  _nearestColumn(chId, lfpIds) {
    const i = this.chIndex.get(chId);
    if (i === undefined) return null;
    let best = null, bd = Infinity;
    lfpIds.forEach((id, j) => {
      const k = this.chIndex.get(Number(id));
      if (k === undefined || this.ch.probe_ids[k] !== this.ch.probe_ids[i]) return;
      const d = Math.abs(this.ch.depth_index[k] - this.ch.depth_index[i]);
      if (d < bd) { bd = d; best = j; }
    });
    return best;
  }

  // ---------------------------------------------------------------- activity (3D glow)
  _glowWeights(spread) {
    const key = Math.round(spread);
    if (this._weights?.key === key) return this._weights.blocks;
    const ch = this.ch;
    const blocks = [];
    for (const p of this.probes) {
      const ci = [], ui = [];
      ch.ids.forEach((_, i) => { if (ch.probe_ids[i] === p.id) ci.push(i); });
      this.unitProbe.forEach((pp, k) => { if (pp === p.id && this.unitCh[k] >= 0) ui.push(k); });
      if (!ci.length || !ui.length) continue;
      // sparse: for each channel only the neurons close enough to matter
      for (const c of ci) {
        const ks = [], ws = [];
        for (const k of ui) {
          const uc = this.unitCh[k];
          let d2;
          if ([ch.ap[c], ch.dv[c], ch.lr[c], ch.ap[uc], ch.dv[uc], ch.lr[uc]].every(Number.isFinite)) {
            d2 = (ch.ap[c] - ch.ap[uc]) ** 2 + (ch.dv[c] - ch.dv[uc]) ** 2 + (ch.lr[c] - ch.lr[uc]) ** 2;
          } else d2 = ((ch.depth_index[c] - ch.depth_index[uc]) * 20) ** 2;
          const wq = Math.exp(-0.5 * d2 / (spread * spread));
          if (wq >= 1e-3) { ks.push(k); ws.push(wq); }
        }
        if (ks.length) blocks.push({ c, ks: Int32Array.from(ks), ws: Float32Array.from(ws) });
      }
    }
    this._weights = { key, blocks };
    return blocks;
  }

  async activity({ t0, t1, bin = 0.02, mode = "spikes", band = "ripple", good_only = true, spread = 60 }) {
    t0 = Math.max(0, +t0);
    bin = Math.min(1, Math.max(0.005, +bin));
    const nBins = Math.max(1, Math.ceil((Math.min(+t1, this.duration) - t0) / bin));
    t1 = t0 + nBins * bin;
    const out = { t0, t1, bin, mode, missing: [] };
    const pad = 3;
    const all = this.units.ids.map((_, k) => k);
    const counts = await this.svc.spikes.bin(all, t0 - pad * bin, bin, nBins + 2 * pad);
    const W = nBins + 2 * pad;
    const rates = new Float32Array(this.nUnits * nBins);
    for (let k = 0; k < this.nUnits; k++) {
      const row = counts.subarray(k * W, (k + 1) * W);
      if (Number.isNaN(row[0]) || (good_only && !this.good[k])) { rates.fill(NaN, k * nBins, (k + 1) * nBins); continue; }
      for (let j = 0; j < W; j++) row[j] /= bin;
      const r = gaussianSmooth(row, 1);
      rates.set(r.subarray(pad, pad + nBins), k * nBins);
    }
    out.unit_rates = rates;
    const nCh = this.ch.ids.length;
    if (mode === "spikes") {
      const vals = new Float32Array(nCh * nBins);
      for (const { c, ks, ws } of this._glowWeights(spread)) {
        const base = c * nBins;
        for (let q = 0; q < ks.length; q++) {
          const wq = ws[q], off = ks[q] * nBins;
          for (let j = 0; j < nBins; j++) { const v = rates[off + j]; if (v === v) vals[base + j] += wq * v; }
        }
      }
      out.channel_values = vals;
      out.units_label = "spikes/s";
    } else {
      const br = bandRange(band) || [150, 250];
      const vals = new Float32Array(nCh * nBins).fill(NaN);
      const edges = Float64Array.from({ length: nBins + 1 }, (_, j) => t0 + j * bin);
      const reads = await Promise.all(this.probes.map(async (p) => {
        if (!p.lfp) return { p, err: `No LFP for ${p.name}` };
        try { return { p, L: await this.svc.lfp(p.id, t0 - 0.5, t1 + 0.5) }; } catch (e) { return { p, err: e.message }; }
      }));
      for (const { p, L, err } of reads) {
        if (err) { out.missing.push({ piece: `lfp_${p.id}`, message: err, permanent: true }); continue; }
        const n = L.t.length;
        if (n < 8) continue;
        for (let j = 0; j < L.nch; j++) {
          const env = bandpass(L.data.subarray(j * n, (j + 1) * n), L.fs, br[0], br[1], true);
          const binned = meanBins(L.t, env, edges);
          const i = this.chIndex.get(Number(L.ids[j]));
          if (i !== undefined) for (let q = 0; q < nBins; q++) vals[i * nBins + q] = binned[q] * 1e6; // µV
        }
      }
      out.channel_values = vals;
      out.units_label = "µV";
    }
    out.spikes = await this.svc.spikes.progress();
    return out;
  }
}

function nanOr(v) { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : NaN; }

function sliceSeries(t, y, a, b) {
  const i0 = lowerBound(t, a), i1 = lowerBound(t, b);
  return { t: t.slice(i0, i1), y: Float32Array.from(y.subarray ? y.subarray(i0, i1) : y.slice(i0, i1)) };
}

// ------------------------------------------------------------------ demo LFP
// Synthetic LFP for the demo sessions, same model as the Python demo.
export function demoLfp(model, probeIndex, t0, t1) {
  const FS = 1250, D = model.duration;
  const w = model.weights[probeIndex];
  const nch = w.theta.length;
  const i0 = Math.max(0, Math.floor(t0 * FS)), i1 = Math.min(Math.floor(D * FS), Math.ceil(t1 * FS));
  const n = Math.max(0, i1 - i0);
  const t = Float64Array.from({ length: n }, (_, i) => (i0 + i) / FS);
  const data = new Float32Array(nch * n);
  if (!n) return { t, data, nch, fs: FS };
  const runT = model.run_t, runV = model.run_v;
  const interp = (x) => {
    const k = Math.min(runT.length - 1, Math.max(0, lowerBound(runT, x)));
    return runV[k];
  };
  const theta = new Float64Array(n), gamma = new Float64Array(n), rip = new Float64Array(n), sw = new Float64Array(n);
  const evc = new Float64Array(n), evt = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const tt = t[i];
    const amp = 0.3 + 0.7 * Math.min(1, Math.max(0, interp(tt) / 15));
    const ph = 2 * Math.PI * 7.8 * tt + 0.6 * Math.sin(2 * Math.PI * 0.05 * tt);
    theta[i] = amp * Math.sin(ph);
    gamma[i] = Math.sin(2 * Math.PI * 42 * tt + 3 * Math.sin(0.3 * tt)) * (0.6 + 0.4 * Math.cos(ph));
  }
  model.ripples.forEach((r, k) => {
    if (r < t[0] - 0.2 || r > t[n - 1] + 0.2) return;
    const a = model.ripple_amp[k], p = model.ripple_phase[k];
    for (let i = 0; i < n; i++) {
      const d = t[i] - r;
      if (Math.abs(d) > 0.15) continue;
      rip[i] += a * Math.exp(-0.5 * (d / 0.012) ** 2) * Math.sin(2 * Math.PI * 185 * d + p);
      sw[i] -= a * Math.exp(-0.5 * (d / 0.03) ** 2);
    }
  });
  model.onsets.forEach((o, k) => {
    if (o < t[0] - 0.6 || o > t[n - 1]) return;
    const ww = model.onset_change[k] ? 1.8 : 1;
    for (let i = 0; i < n; i++) {
      for (const [arr, lat] of [[evc, 0.05], [evt, 0.03]]) {
        const tau = t[i] - o - lat;
        if (tau < -0.08 || tau > 0.25) continue;
        arr[i] += ww * (-Math.exp(-0.5 * (tau / 0.012) ** 2) + 0.55 * Math.exp(-0.5 * ((tau - 0.06) / 0.03) ** 2));
      }
    }
  });
  // smooth noise shared along the probe (3 slow sources) + independent noise, seeded per 1-s chunk
  const lat = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  let chunk = -1, R = null, state = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const c = Math.floor((i0 + i) / FS);
    if (c !== chunk) { chunk = c; R = rng(model.seed * 1000 + probeIndex * 97 + c * 7919); state = [R.normal(), R.normal(), R.normal()]; }
    for (let q = 0; q < 3; q++) {
      const a = [0.995, 0.97, 0.8][q];
      state[q] = a * state[q] + Math.sqrt(1 - a * a) * R.normal();
      lat[q][i] = state[q];
    }
  }
  const uv = 1e-6;
  const R2 = rng(model.seed * 31 + probeIndex * 131 + i0);
  for (let c = 0; c < nch; c++) {
    const base = c * n;
    for (let i = 0; i < n; i++) {
      data[base + i] = uv * (90 * w.theta[c] * theta[i] + 15 * w.gamma[c] * gamma[i] + 110 * w.ripple[c] * rip[i]
        + 260 * w.sw[c] * sw[i] + 180 * w.ev_ctx[c] * evc[i] + 160 * w.ev_thal[c] * evt[i]
        + 28 * w.inb[c] * (w.noise[0][c] * lat[0][i] + w.noise[1][c] * lat[1][i] + w.noise[2][c] * lat[2][i])
        + 6 * R2.normal());
    }
  }
  return { t, data, nch, fs: FS };
}
