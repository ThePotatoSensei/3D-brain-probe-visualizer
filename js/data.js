// Loads data around the time cursor: a trace buffer (wider than the visible
// window so scrolling is smooth) and an activity buffer that drives the 3D glow.
// Only small, processed arrays come from the server.

import { api, ApiError, dec } from "./api.js?v=f7913d66e1";

function percentile(arr, p) {
  const vals = [];
  const step = Math.max(1, Math.floor(arr.length / 20000));
  for (let i = 0; i < arr.length; i += step) {
    const v = arr[i];
    if (Number.isFinite(v) && v > 0) vals.push(v);
  }
  if (!vals.length) return 1;
  vals.sort((a, b) => a - b);
  return vals[Math.min(vals.length - 1, Math.floor((p / 100) * vals.length))];
}

// Subtract each row's median over the buffer, so a glow shows change from that
// channel's (or neuron's) own resting level instead of its absolute value.
function subtractBaseline(mat, nRows) {
  if (!mat || !nRows) return mat;
  const nb = mat.length / nRows;
  const out = new Float32Array(mat.length);
  const tmp = new Float32Array(nb);
  for (let r = 0; r < nRows; r++) {
    let k = 0;
    for (let j = 0; j < nb; j++) { const v = mat[r * nb + j]; if (Number.isFinite(v)) tmp[k++] = v; }
    if (!k) { out.fill(NaN, r * nb, (r + 1) * nb); continue; }
    const med = tmp.subarray(0, k).sort()[k >> 1];
    for (let j = 0; j < nb; j++) {
      const v = mat[r * nb + j];
      out[r * nb + j] = Number.isFinite(v) ? Math.max(0, v - med) : NaN;
    }
  }
  return out;
}

export class DataLoader {
  constructor({ onTraces, onActivity, onError }) {
    this.onTraces = onTraces;
    this.onActivity = onActivity;
    this.onError = onError;
    this.reset(null);
  }

  reset(session) {
    this.session = session;
    this.traces = null; this.fast = null; this._tAbort?.abort(); this._tPending = null;
    this.lfpBuf = null; this._lAbort?.abort(); this._lPending = null;
    this.activity = null; this.activityKey = null; this._aAbort?.abort(); this._aPending = null;
    this.ref = null; this.unitRef = null;
  }

  // ----------------------------------------------------------------- traces
  // Two requests: everything stored on the device (spikes, behaviour, stimuli)
  // comes back at once; LFP, which may have to be streamed, follows on its own.
  ensureTraces({ time, window, lfp, spikeChannels = [], spectro = [], runMax = 5, areas, band, goodOnly, playing, duration, width }) {
    if (!this.session) return;
    const [w0, w1] = window;
    const span = w1 - w0;
    const range = () => [Math.max(0, playing ? w0 - 0.25 * span : w0 - span), Math.min(duration, playing ? w1 + 2.75 * span : w1 + span)];
    const covers = (b) => b && w0 >= b.t0 - 1e-6 && w1 <= b.t1 + 1e-6 && !(playing && w1 > b.t1 - 0.5 * span && b.t1 < duration);
    const { dataset, id } = this.session;
    this._lfpWanted = JSON.stringify({ lfp, band, spectro, runMax });

    // ---- fast part
    const fastKey = JSON.stringify({ spikeChannels, areas, goodOnly });
    const f = this.fast;
    const stale = f && f.partial && Date.now() - f.at > 3000; // spikes still downloading: refresh
    const pend = this._tPending;
    if (!(f && !stale && f.key === fastKey && covers(f)) && !(pend && pend.key === fastKey && covers(pend))) {
      const [t0, t1] = range();
      this._tAbort?.abort();
      const ctrl = new AbortController();
      this._tAbort = ctrl;
      this._tPending = { key: fastKey, t0, t1 };
      api.traces(dataset, id, { t0, t1, lfp: [], areas, band, good_only: goodOnly, width: Math.round(width * 3), spike_channels: spikeChannels }, ctrl.signal)
        .then((r) => {
          if (ctrl.signal.aborted) return;
          this._tPending = null;
          this.fast = {
            key: fastKey, t0: r.t0, t1: r.t1,
            chSpikes: new Map((r.channel_spikes || []).map((x) => [x.channel_id, {
              unitIds: x.unit_ids, offsets: Array.isArray(x.offsets) ? x.offsets : Array.from(dec(x.offsets)), times: dec(x.times), loading: !!x.loading,
            }])),
            pop: new Map(r.pop.map((x) => [x.area, { t: dec(x.t), y: dec(x.y), n: x.n_units, of: x.of_units, loading: !!x.loading }])),
            spikes: r.spikes || null, at: Date.now(), partial: !!(r.spikes && !r.spikes.complete && r.spikes.wanted !== false),
            running: { t: dec(r.running.t), y: dec(r.running.y) },
            pupil: r.pupil ? { t: dec(r.pupil.t), y: dec(r.pupil.y) } : null,
            stimulus: { starts: dec(r.stimulus.starts), stops: dec(r.stimulus.stops), names: r.stimulus.names, is_change: r.stimulus.is_change },
            events: Object.fromEntries(Object.entries(r.events).map(([k, v]) => [k, dec(v)])),
          };
          this._emit();
        })
        .catch((e) => {
          if (e.name === "AbortError") return;
          this._tPending = null;
          this.onError?.(e);
        });
    }

    // ---- LFP
    if (!lfp.length) { this.lfpBuf = null; this._lAbort?.abort(); this._lPending = null; return; }
    // LFP is thinned to the screen width: when the window gets much shorter
    // (zooming in), fetch again at full detail instead of stretching old points
    const lfpKey = `${this._lfpWanted}|${Math.round(Math.log2(span) * 2)}`;
    const L = this.lfpBuf, lp = this._lPending;
    if ((L && L.key === lfpKey && covers(L)) || (lp && lp.key === lfpKey && covers(lp))) return;
    const [t0, t1] = range();
    this._lAbort?.abort();
    const ctrl = new AbortController();
    this._lAbort = ctrl;
    this._lPending = { key: lfpKey, t0, t1 };
    this._emit(); // shows "loading LFP"
    api.traces(dataset, id, { t0, t1, lfp, band, good_only: goodOnly, width: Math.round(width * 3), spectro, run_max: runMax }, ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return;
        this._lPending = null;
        this.lfpBuf = {
          key: lfpKey, t0: r.t0, t1: r.t1, missing: r.missing,
          spectro: new Map((r.spectro || []).map((x) => {
            const t = dec(x.t), f = dec(x.f);
            return [x.channel_id, { t, f, db: dec(x.db), nf: f.length, ripples: x.ripples || [], rejected: x.rejected || null, baselineS: x.baseline_s ?? null }];
          })),
          lfp: new Map(r.lfp.map((x) => [x.channel_id, { t: dec(x.t), y: dec(x.y), source: x.source_channel_id ?? x.channel_id }])),
        };
        this._emit();
      })
      .catch((e) => {
        if (e.name === "AbortError") return;
        this._lPending = null;
        this._emit();
        this.onError?.(e);
      });
  }

  _emit() {
    if (!this.fast) return;
    const L = this.lfpBuf && this.lfpBuf.key.startsWith(`${this._lfpWanted}|`) ? this.lfpBuf : null;
    const buf = {
      ...this.fast,
      lfp: L ? L.lfp : new Map(),
      spectro: L?.spectro || new Map(),
      missing: L ? L.missing : [],
      lfpLoading: !!this._lPending,
    };
    this.traces = buf;
    this.onTraces(buf);
  }

  // --------------------------------------------------------------- activity
  ensureActivity({ time, mode, band, goodOnly, bin, spread, baseline, nChannels, nUnits, playing, duration, span }) {
    if (!this.session) return;
    const key = JSON.stringify({ mode, band, goodOnly, bin, spread, baseline });
    const a = this.activity;
    if (a && a.key !== key && this._keyMode(a.key) !== mode) { this.ref = null; this.unitRef = null; }
    const margin = playing ? 0.25 * span : 0.05 * span;
    const stale = a && a.partial && Date.now() - a.at > 3000;
    const fresh = a && !stale && a.key === key && time >= a.t0 && time <= a.t1 - (a.t1 < duration ? margin : 0);
    if (fresh) return;
    const pend = this._aPending;
    if (pend && pend.key === key && time >= pend.t0 && time <= pend.t1 - margin) return;
    const t0 = Math.max(0, time - (playing ? 0.1 : 0.4) * span);
    const t1 = Math.min(duration, t0 + span);
    this._aAbort?.abort();
    const ctrl = new AbortController();
    this._aAbort = ctrl;
    this._aPending = { key, t0, t1 };
    const { dataset, id } = this.session;
    api.activity(dataset, id, { t0, t1, bin, mode, band, good_only: goodOnly, spread }, ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return;
        this._aPending = null;
        let channel = dec(r.channel_values), units = dec(r.unit_rates);
        if (baseline) { channel = subtractBaseline(channel, nChannels); units = subtractBaseline(units, nUnits); }
        // colour scale: 99th percentile, smoothed between buffers so the glow does not flicker
        const p = percentile(channel, 99.5), pu = percentile(units, 99.5);
        this.ref = this.ref ? 0.6 * this.ref + 0.4 * p : p;
        this.unitRef = this.unitRef ? 0.6 * this.unitRef + 0.4 * pu : pu;
        this.activity = {
          key, t0: r.t0, t1: r.t1, bin: r.bin, mode: r.mode, label: r.units_label,
          channel, units, ref: this.ref, unitRef: this.unitRef, missing: r.missing,
          spikes: r.spikes || null, at: Date.now(), partial: !!(r.spikes && !r.spikes.complete && r.spikes.wanted !== false),
        };
        this.onActivity(this.activity);
      })
      .catch((e) => {
        if (e.name === "AbortError") return;
        this._aPending = null;
        if (e instanceof ApiError || e instanceof TypeError) this.onError?.(e);
      });
  }

  _keyMode(key) {
    try { return JSON.parse(key).mode; } catch { return null; }
  }
}
