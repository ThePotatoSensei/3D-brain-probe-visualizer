// Classic stacked trace view (LFP, population firing rate, running, pupil,
// stimulus, task events), one uPlot chart per row, all sharing the time cursor.

import uPlot from "uplot";
import { lut } from "./colormaps.js?v=f7913d66e1";
import { bisect, fmtNum, h, niceNumber } from "./util.js?v=f7913d66e1";

const PALETTE = ["#4e9be6", "#ff9a3c", "#59c15a", "#ef5b5b", "#b28ae0", "#c4876e", "#f08ccd", "#c7cc4a", "#3fd1e0", "#a0a0a0"];
const AXIS = "#8693a6", GRID = "#1e2838";
const UNIT_COLORS = ["#ffd166", "#06d6a0", "#ef476f", "#4cc9f0", "#f78c6b", "#c77dff", "#90be6d", "#f9c74f"];
const LANE = 5, MAX_LANES = 16; // px per neuron in the spike raster under a channel row

export class TracePanel {
  constructor(container, { onSeek, onZoom, ruler } = {}) {
    this.container = container;
    this.ruler = ruler || null; // canvas: time scale that stays visible above the rows
    this.onSeek = onSeek;
    this.onZoom = onZoom;
    this.rows = [];      // [{spec, plot, el}]
    this.buffer = null;
    this.window = [0, 2];
    this.time = 0;
    this.settings = null;
    new ResizeObserver(() => this._resize()).observe(container);
    container.addEventListener("wheel", (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      this.onZoom?.(e.deltaY > 0 ? 1.25 : 0.8);
    }, { passive: false });
  }

  // specs: [{key, kind, label, color, unit, note}]
  setRows(specs, settings) {
    this.settings = settings;
    // rebuild the charts only when rows change; titles and notes update in place
    const sig = JSON.stringify(specs.map((s) => [s.key, s.color, s.nUnits, s.kind, !!s.lfpId || s.lfpId === 0])) + settings.traceHeight;
    if (sig === this._sig) {
      for (const row of this.rows) {
        const next = specs.find((x) => x.key === row.spec.key);
        if (!next) continue;
        if (next.label !== row.spec.label) row.el.querySelector(".label").textContent = next.label;
        row.spec = next;
      }
      this.updateNotes(Object.fromEntries(specs.map((s) => [s.key, s.note || ""])));
      this._refreshData();
      return;
    }
    this._sig = sig;
    for (const r of this.rows) r.plot?.destroy();
    this.container.replaceChildren();
    this.rows = [];
    if (!specs.length) {
      this._drawRuler();
      this.container.append(h("div", { class: "trace-empty" }, "No traces to show. Pick channels in the Channels tab, or turn rows on in Settings."));
      return;
    }
    specs.forEach((spec, i) => {
      const last = i === specs.length - 1;
      const el = h("div", { class: "trace-row" },
        h("div", { class: "label", style: { color: spec.color } }, spec.label),
        spec.note ? h("div", { class: "note" }, spec.note) : null);
      this.container.append(el);
      const row = { spec, el, yRange: null, last };
      row.plot = this._makePlot(row, last);
      el.append(row.plot.root);
      this.rows.push(row);
    });
    this._refreshData();
  }

  _lanes(spec) { return spec.spikes ? Math.min(MAX_LANES, spec.nUnits || 0) : 0; }

  _rasterPx(spec) { return this._lanes(spec) ? this._lanes(spec) * LANE + 6 : 0; }

  _height(spec, last) {
    const base = spec.kind === "stimulus" ? 34 : spec.kind === "events" ? 40 : spec.kind === "spectro" ? 96
      : spec.kind === "lfp" && !spec.lfpId && spec.lfpId !== 0 ? 10 : this.settings.traceHeight;
    return base + this._rasterPx(spec) + (last ? 24 : 0) + 18;
  }

  _makePlot(row, last) {
    const { spec } = row;
    const self = this;
    const stepped = spec.kind === "stimulus";
    const opts = {
      width: Math.max(200, this.container.clientWidth - 12),
      height: this._height(spec, last),
      padding: [18, 84, 0, 14],
      legend: { show: false },
      cursor: {
        x: true, y: false, points: { show: false },
        drag: { x: false, y: false, setScale: false },
        sync: { key: "bv-traces" },
      },
      scales: { x: { time: false, auto: false }, y: { auto: false } },
      axes: [
        {
          stroke: AXIS, grid: { stroke: GRID, width: 1 }, ticks: { stroke: GRID, width: 1, size: last ? 4 : 0 },
          size: last ? 24 : 0, font: "11px system-ui", values: last ? (u, vals) => vals.map((v) => fmtNum(v)) : () => [],
        },
        { show: false },
      ],
      series: [
        {},
        {
          stroke: spec.color,
          width: spec.kind === "lfp" ? 1 : 1.4,
          fill: stepped ? spec.color + "44" : undefined,
          paths: stepped ? uPlot.paths.stepped({ align: 1 }) : undefined,
          points: { show: false },
          spanGaps: false,
        },
      ],
      hooks: { draw: [(u) => self._drawOverlay(u, row)] },
    };
    const plot = new uPlot(opts, [new Float64Array([0, 1]), new Float32Array([NaN, NaN])]);
    // click / drag on a trace moves the time cursor
    let dragging = false;
    const seek = (e) => {
      const x = e.clientX - plot.over.getBoundingClientRect().left;
      this.onSeek?.(plot.posToVal(x, "x"));
    };
    plot.over.addEventListener("pointerdown", (e) => { dragging = true; plot.over.setPointerCapture(e.pointerId); seek(e); });
    plot.over.addEventListener("pointermove", (e) => {
      if (dragging) { seek(e); return; }
      plot.over.title = this._hoverText(row, plot, e);
    });
    plot.over.addEventListener("pointerup", () => { dragging = false; });
    return plot;
  }

  // small orange note under a row's label (e.g. "Downloading LFP…")
  updateNotes(notes) {
    for (const row of this.rows) {
      if (!(row.spec.key in notes)) continue;
      const text = notes[row.spec.key];
      let el = row.el.querySelector(".note");
      if (!text) { el?.remove(); continue; }
      if (!el) { el = h("div", { class: "note" }); row.el.append(el); }
      el.textContent = text;
    }
  }

  setBuffer(buffer) {
    this.buffer = buffer;
    this._refreshData();
  }

  _dataFor(spec) {
    const b = this.buffer;
    if (!b) return null;
    switch (spec.kind) {
      case "lfp": return spec.lfpId != null ? b.lfp.get(spec.lfpId) || null : null;
      case "pop": return b.pop.get(spec.area) || null;
      case "running": return b.running;
      case "pupil": return b.pupil || null;
      case "stimulus": {
        if (!b.stimulusStep) {
          const s = b.stimulus;
          const n = s.starts.length;
          const x = new Float64Array(n * 2 + 2), y = new Float32Array(n * 2 + 2);
          x[0] = b.t0; y[0] = 0;
          for (let i = 0; i < n; i++) {
            x[1 + 2 * i] = s.starts[i]; y[1 + 2 * i] = 1;
            x[2 + 2 * i] = s.stops[i]; y[2 + 2 * i] = 0;
          }
          x[n * 2 + 1] = Math.max(b.t1, x[n * 2] + 1e-6); y[n * 2 + 1] = 0;
          // keep x increasing for uPlot
          for (let i = 1; i < x.length; i++) if (x[i] <= x[i - 1]) x[i] = x[i - 1] + 1e-9;
          b.stimulusStep = { t: x, y };
        }
        return b.stimulusStep;
      }
      case "events": case "spectro": return { t: new Float64Array([b.t0, b.t1]), y: new Float32Array([NaN, NaN]) };
      default: return null;
    }
  }

  _refreshData() {
    for (const row of this.rows) {
      const d = this._dataFor(row.spec);
      row.data = d;
      if (d && d.t.length > 1) row.plot.setData([d.t, d.y], false);
      else row.plot.setData([new Float64Array([this.window[0], this.window[1]]), new Float32Array([NaN, NaN])], false);
      row.yRange = null;
    }
    this._applyWindow();
  }

  setWindow(t0, t1, time) {
    this.window = [t0, t1];
    this.time = time;
    this._applyWindow();
  }

  _yRange(row) {
    const { spec, data } = row;
    if (spec.kind === "stimulus") return [-0.08, 1.25];
    if (spec.kind === "events" || spec.kind === "spectro") return [0, 1];
    if (this.settings.scaleMode === "locked" && row.locked) return row.locked;
    // leave room at the bottom of a channel row for its spike raster
    const rf = spec.kind === "lfp" && this._lanes(spec) ? Math.min(0.8, this._rasterPx(spec) / Math.max(1, this._height(spec, row.last) - 18 - (row.last ? 24 : 0))) : 0;
    row.rasterFrac = rf;
    const room = ([lo, hi]) => (rf ? [lo - ((hi - lo) * rf) / (1 - rf), hi] : [lo, hi]);
    if (!data || data.t.length < 2) return room([0, 1]);
    const [t0, t1] = this.window;
    const a = Math.max(0, bisect(data.t, t0)), b = Math.min(data.t.length - 1, bisect(data.t, t1) + 1);
    let lo = Infinity, hi = -Infinity;
    for (let i = a; i <= b; i++) {
      const v = data.y[i];
      if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    if (!Number.isFinite(lo)) return [0, 1];
    if (spec.kind === "pop" || spec.kind === "running") lo = Math.min(lo, 0);
    if (spec.kind === "running") {
      // keep the whole session's range in view, so fast or backward running is never cut off
      hi = Math.max(hi, this.settings.runThreshold * 1.3, this.runningRange?.[1] ?? -Infinity);
      lo = Math.min(lo, this.runningRange?.[0] ?? 0);
    }
    if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
    const pad = (hi - lo) * 0.06;
    const r = room([lo - pad, hi + pad]);
    row.locked = r;
    return r;
  }

  // time scale above the rows, lined up with the plots
  _drawRuler() {
    const c = this.ruler;
    if (!c) return;
    const first = this.rows[0]?.plot;
    c.hidden = !first;
    if (!first) return;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, hgt = c.clientHeight;
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(hgt * dpr); }
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    const pr = first.over.getBoundingClientRect(), cr = c.getBoundingClientRect();
    const x0 = pr.left - cr.left, pw = pr.width;
    const [t0, t1] = this.window;
    if (!(t1 > t0) || pw <= 0) return;
    const X = (t) => x0 + ((t - t0) / (t1 - t0)) * pw;
    const step = niceNumber((t1 - t0) / Math.max(2, Math.floor(pw / 80)));
    const dec = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
    ctx.font = "11px system-ui";
    ctx.fillStyle = AXIS; ctx.strokeStyle = AXIS;
    ctx.textAlign = "center";
    for (let t = Math.ceil(t0 / step) * step; t <= t1 + 1e-9; t += step) {
      const x = X(t);
      ctx.fillRect(Math.round(x), hgt - 6, 1, 6);
      ctx.fillText(`${t.toFixed(dec)} s`, x, hgt - 9);
    }
    const xt = X(this.time);
    if (xt >= x0 && xt <= x0 + pw) {
      ctx.fillStyle = "#ffffff";
      ctx.beginPath(); ctx.moveTo(xt - 5, 0); ctx.lineTo(xt + 5, 0); ctx.lineTo(xt, 7); ctx.fill();
    }
  }

  _applyWindow() {
    this._drawRuler();
    const [t0, t1] = this.window;
    for (const row of this.rows) {
      const [y0, y1] = this._yRange(row);
      row.plot.batch(() => {
        row.plot.setScale("x", { min: t0, max: t1 });
        row.plot.setScale("y", { min: y0, max: y1 });
      });
    }
  }

  unlockScales() {
    for (const r of this.rows) r.locked = null;
    this._applyWindow();
  }

  _resize() {
    const w = Math.max(200, this.container.clientWidth - 12);
    this.rows.forEach((r, i) => r.plot.setSize({ width: w, height: this._height(r.spec, i === this.rows.length - 1) }));
    this._drawRuler();
  }

  // spectrogram as a picture: built once per buffer (log frequency axis), then stretched to the time axis
  _spectroImage(sg) {
    if (sg._img) return sg._img;
    const { t, f, db, nf } = sg;
    const nc = t.length, H = 96, F0 = 2, F1 = Math.min(300, f[nf - 1]);
    const c = document.createElement("canvas");
    c.width = Math.max(1, nc); c.height = H;
    const ctx = c.getContext("2d"), img = ctx.createImageData(c.width, H);
    // colour range: robust limits over the whole picture
    const vals = Array.from(db).filter(Number.isFinite).sort((a, b) => a - b);
    const lo = vals[Math.floor(vals.length * 0.05)] ?? 0, hi = vals[Math.floor(vals.length * 0.995)] ?? 1;
    const L = lut("inferno"), df = f[1] - f[0] || 1;
    for (let y = 0; y < H; y++) {
      const fy = Math.exp(Math.log(F1) - ((y + 0.5) / H) * (Math.log(F1) - Math.log(F0)));
      const k = Math.min(nf - 1, Math.max(0, Math.round(fy / df) - 1));
      for (let x = 0; x < nc; x++) {
        const v = Math.min(1, Math.max(0, (db[x * nf + k] - lo) / (hi - lo || 1)));
        const li = Math.round(v * 255) * 3, o = (y * nc + x) * 4;
        img.data[o] = L[li] * 255; img.data[o + 1] = L[li + 1] * 255; img.data[o + 2] = L[li + 2] * 255; img.data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    sg._img = { canvas: c, F0, F1 };
    return sg._img;
  }

  _drawSpectro(u, row) {
    const sg = this.buffer?.spectro?.get(row.spec.lfpId);
    const { ctx } = u, { left, top, width, height } = u.bbox, px = uPlot.pxRatio;
    if (!sg || sg.t.length < 2) {
      ctx.fillStyle = AXIS; ctx.font = `${11 * px}px system-ui`;
      ctx.fillText("waiting for LFP…", left + 6 * px, top + height / 2);
      return;
    }
    const im = this._spectroImage(sg);
    const dt = (sg.t[sg.t.length - 1] - sg.t[0]) / (sg.t.length - 1);
    const xa = u.valToPos(sg.t[0] - dt / 2, "x", true), xb = u.valToPos(sg.t[sg.t.length - 1] + dt / 2, "x", true);
    ctx.save();
    ctx.beginPath(); ctx.rect(left, top, width, height); ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(im.canvas, xa, top, xb - xa, height);
    const yOf = (hz) => top + height * (Math.log(im.F1) - Math.log(hz)) / (Math.log(im.F1) - Math.log(im.F0));
    // ripples: boxes in the 150–250 Hz band
    if (row.spec.ripples !== false) {
      ctx.strokeStyle = "#4cc2ff"; ctx.lineWidth = 1.5 * px;
      for (const r of sg.ripples) {
        const a = u.valToPos(r.start, "x", true), b = u.valToPos(r.stop, "x", true);
        ctx.strokeRect(a, yOf(250), Math.max(3 * px, b - a), yOf(150) - yOf(250));
      }
    }
    ctx.restore();
    // frequency scale on the right
    ctx.fillStyle = AXIS; ctx.font = `${10 * px}px system-ui`;
    for (const hz of [5, 20, 80, 200]) {
      if (hz < im.F0 || hz > im.F1) continue;
      const y = yOf(hz);
      ctx.fillRect(left + width, y, 4 * px, 1 * px);
      ctx.fillText(`${hz} Hz`, left + width + 7 * px, y + 3.5 * px);
    }
  }

  // tooltip text: neuron rates on the raster, frequency on the spectrogram
  _hoverText(row, plot, e) {
    const r = plot.over.getBoundingClientRect();
    const y = e.clientY - r.top, x = e.clientX - r.left;
    const spec = row.spec;
    if (spec.kind === "spectro") {
      const sg = this.buffer?.spectro?.get(spec.lfpId);
      if (!sg) return "";
      const im = this._spectroImage(sg);
      const hz = Math.exp(Math.log(im.F1) - (y / r.height) * (Math.log(im.F1) - Math.log(im.F0)));
      const t = plot.posToVal(x, "x");
      const rip = sg.ripples.find((q) => t >= q.start - 0.01 && t <= q.stop + 0.01);
      return `${hz.toFixed(hz < 20 ? 1 : 0)} Hz at ${t.toFixed(3)} s${rip ? ` · ripple: ~${rip.freq} Hz, ${Math.round((rip.stop - rip.start) * 1000)} ms, peak ${rip.sd} SD above baseline` : ""}`;
    }
    if (spec.kind === "lfp" && this._lanes(spec) && this.buffer?.chSpikes) {
      const lanes = this._lanes(spec), rasterTop = r.height - (this._rasterPx(spec) - 3);
      if (y < rasterTop - 2) return "";
      const lane = Math.floor((y - rasterTop) / LANE);
      const sp = this.buffer.chSpikes.get(spec.channelId);
      if (!sp || lane < 0 || lane >= lanes) return "";
      const span = this.buffer.t1 - this.buffer.t0;
      const lines = [];
      sp.unitIds.forEach((id, k) => {
        if (k % lanes !== lane) return;
        const n = sp.offsets[k + 1] - sp.offsets[k];
        lines.push(`neuron ${id}: ${fmtNum(n / span)} spikes/s here (${n} spikes in ${span.toFixed(1)} s)`);
      });
      return lines.join("\n");
    }
    return "";
  }

  // cursor line, scale bar, run threshold, events
  _drawOverlay(u, row) {
    const { ctx } = u;
    const { left, top, width, height } = u.bbox;
    const px = uPlot.pxRatio;
    const spec = row.spec;
    ctx.save();

    if (spec.kind === "running" && this.settings.runThreshold > 0) {
      const y = u.valToPos(this.settings.runThreshold, "y", true);
      ctx.strokeStyle = "#ff4d4d";
      ctx.setLineDash([2 * px, 3 * px]);
      ctx.lineWidth = 1.5 * px;
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(left + width, y); ctx.stroke();
      ctx.setLineDash([]);
    }

    if (spec.kind === "stimulus" && this.buffer) {
      const s = this.buffer.stimulus;
      ctx.fillStyle = "#ffb347";
      for (let i = 0; i < s.starts.length; i++) {
        if (!s.is_change[i]) continue;
        const x = u.valToPos(s.starts[i], "x", true);
        if (x < left || x > left + width) continue;
        ctx.fillRect(x - px, top, 2 * px, height);
      }
    }

    if (spec.kind === "events" && this.buffer) {
      const ev = this.buffer.events;
      const lanes = [["image_changes", "#ffb347", 0.15], ["licks", "#dde4ee", 0.5], ["rewards", "#4cc2ff", 0.82]];
      lanes.forEach(([name, color, frac]) => {
        const arr = ev[name];
        if (!arr) return;
        ctx.fillStyle = color;
        const yc = top + height * frac;
        for (let i = 0; i < arr.length; i++) {
          const x = u.valToPos(arr[i], "x", true);
          if (x < left || x > left + width) continue;
          if (name === "rewards") {
            ctx.beginPath(); ctx.moveTo(x, yc - 5 * px); ctx.lineTo(x - 4 * px, yc + 3 * px); ctx.lineTo(x + 4 * px, yc + 3 * px); ctx.fill();
          } else ctx.fillRect(x - 0.75 * px, yc - 5 * px, 1.5 * px, 10 * px);
        }
      });
      ctx.font = `${10 * px}px system-ui`;
      ctx.fillStyle = AXIS;
      ctx.fillText("changes · licks · rewards", left + width + 6 * px, top + height * 0.55);
    }

    if (spec.kind === "spectro") this._drawSpectro(u, row);

    // ripples found on this channel: a mark at the top with the frequency
    if (spec.kind === "lfp" && spec.ripples && spec.lfpId != null) {
      const sg = this.buffer?.spectro?.get(spec.lfpId);
      ctx.fillStyle = "#4cc2ff";
      ctx.font = `${10 * px}px system-ui`;
      for (const r of sg?.ripples || []) {
        const x = u.valToPos(r.peak, "x", true);
        if (x < left || x > left + width) continue;
        const xa = u.valToPos(r.start, "x", true), xb = u.valToPos(r.stop, "x", true);
        ctx.fillRect(xa, top, Math.max(2 * px, xb - xa), 3 * px);
        ctx.fillText(`ripple ~${r.freq} Hz · ${r.sd} SD`, x + 4 * px, top + 13 * px);
      }
    }

    // spike raster: one lane per neuron near this channel
    if (spec.kind === "lfp" && this._lanes(spec) && this.buffer?.chSpikes) {
      const sp = this.buffer.chSpikes.get(spec.channelId);
      const lanes = this._lanes(spec);
      const y0 = top + height - (this._rasterPx(spec) - 3) * px;
      ctx.fillStyle = "#ffffff0d";
      ctx.fillRect(left, y0 - 2 * px, width, lanes * LANE * px + 2 * px);
      if (sp) {
        sp.unitIds.forEach((_, k) => {
          const lane = k % lanes;
          ctx.fillStyle = UNIT_COLORS[k % UNIT_COLORS.length];
          const yl = y0 + lane * LANE * px;
          for (let i = sp.offsets[k]; i < sp.offsets[k + 1]; i++) {
            const x = u.valToPos(sp.times[i], "x", true);
            if (x < left || x > left + width) continue;
            ctx.fillRect(x - 0.6 * px, yl, 1.2 * px, (LANE - 1.5) * px);
          }
        });
      }
    }

    // scale bar on the right
    if (spec.unit && spec.kind !== "stimulus" && spec.kind !== "events") {
      const ys = u.scales.y;
      const span = ys.max - ys.min;
      const base = ys.min + span * ((row.rasterFrac || 0) + 0.12);
      const bar = niceNumber(span * (1 - (row.rasterFrac || 0)) * 0.3);
      const yb = u.valToPos(base, "y", true);
      const yt = u.valToPos(base + bar, "y", true);
      const x = left + width + 10 * px;
      ctx.strokeStyle = "#dde4ee";
      ctx.lineWidth = 3 * px;
      ctx.beginPath(); ctx.moveTo(x, yb); ctx.lineTo(x, yt); ctx.stroke();
      ctx.fillStyle = "#dde4ee";
      ctx.font = `${11 * px}px system-ui`;
      ctx.fillText(`${fmtNum(bar)} ${spec.unit}`, x + 7 * px, (yb + yt) / 2 + 4 * px);
    }
    if (spec.kind === "stimulus") {
      ctx.fillStyle = AXIS;
      ctx.font = `${10 * px}px system-ui`;
      ctx.fillText("ON", left + width + 8 * px, u.valToPos(1, "y", true) + 4 * px);
      ctx.fillText("OFF", left + width + 8 * px, u.valToPos(0, "y", true));
    }

    // time cursor
    const xt = u.valToPos(this.time, "x", true);
    if (xt >= left && xt <= left + width) {
      ctx.strokeStyle = "#ffffffcc";
      ctx.lineWidth = 1 * px;
      ctx.beginPath(); ctx.moveTo(xt, top - 14 * px); ctx.lineTo(xt, top + height); ctx.stroke();
    }
    ctx.restore();
  }
}

export { PALETTE };
