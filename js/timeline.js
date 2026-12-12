// Whole-session timeline: stimulus epochs, running speed, population rate,
// task events, bookmarks, the visible trace window and the time cursor.
// Click or drag to move, scroll to zoom, double-click to reset the zoom.

import { fmtTime } from "./util.js?v=f7913d66e1";


const EPOCH_COLORS = ["#2b4a6f", "#4a3b6b", "#2f5b4a", "#6b4a2b", "#5b2f4a", "#3b5b6b", "#5b5b2f"];

export class Timeline {
  constructor(canvas, { onSeek, onBookmarkClick } = {}) {
    this.canvas = canvas;
    this.onSeek = onSeek;
    this.onBookmarkClick = onBookmarkClick;
    this.ctx = canvas.getContext("2d");
    this.duration = 0;
    this.view = [0, 1];
    this.time = 0;
    this.window = [0, 0];
    this.overview = null;
    this.bookmarks = [];
    this.epochColor = new Map();
    new ResizeObserver(() => this.draw()).observe(canvas);
    this._bind();
  }

  setOverview(ov) {
    this.overview = ov;
    this.duration = ov ? ov.duration : 0;
    this.view = [0, this.duration || 1];
    this.epochColor.clear();
    for (const e of ov?.epochs || []) {
      if (!this.epochColor.has(e.name)) this.epochColor.set(e.name, EPOCH_COLORS[this.epochColor.size % EPOCH_COLORS.length]);
    }
    this.draw();
  }

  setState({ time, window, bookmarks }) {
    if (time !== undefined) this.time = time;
    if (window) this.window = window;
    if (bookmarks) this.bookmarks = bookmarks;
    // keep the cursor visible when zoomed in
    const [v0, v1] = this.view, span = v1 - v0;
    if (this.duration && (this.time < v0 || this.time > v1)) {
      const s = Math.max(0, Math.min(this.duration - span, this.time - span * 0.2));
      this.view = [s, s + span];
    }
    this.draw();
  }

  _x(t) {
    const [v0, v1] = this.view;
    return ((t - v0) / (v1 - v0)) * this.cssW;
  }

  _t(x) {
    const [v0, v1] = this.view;
    return v0 + (x / this.cssW) * (v1 - v0);
  }

  draw() {
    const c = this.canvas, ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    }
    this.cssW = w; this.cssH = h;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#0b0e14";
    ctx.fillRect(0, 0, w, h);
    const ov = this.overview;
    if (!ov) {
      ctx.fillStyle = "#8693a6";
      ctx.font = "12px system-ui";
      ctx.fillText("Timeline appears when a session is open", 12, h / 2 + 4);
      return;
    }
    const bandH = 16, axisH = 14, plotTop = bandH + 2, plotH = h - bandH - axisH - 4;

    // epochs
    ctx.font = "11px system-ui";
    for (const e of ov.epochs) {
      const x0 = Math.max(0, this._x(e.start)), x1 = Math.min(w, this._x(e.stop));
      if (x1 <= x0) continue;
      ctx.fillStyle = this.epochColor.get(e.name);
      ctx.fillRect(x0, 0, x1 - x0, bandH);
      ctx.fillStyle = "#dde4ee";
      if (x1 - x0 > 50) {
        ctx.save(); ctx.beginPath(); ctx.rect(x0, 0, x1 - x0, bandH); ctx.clip();
        ctx.fillText(e.name.replaceAll("_", " "), x0 + 4, 12);
        ctx.restore();
      }
    }

    // running speed (filled) and population rate (line)
    const t = ov.t, run = ov.running, pop = ov.pop_rate;
    const drawSeries = (arr, color, fill) => {
      let max = 0;
      for (const v of arr) if (Number.isFinite(v) && v > max) max = v;
      if (!max) return;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < t.length; i++) {
        const x = this._x(t[i]);
        if (x < -2 || x > w + 2) continue;
        const v = Number.isFinite(arr[i]) ? arr[i] : 0;
        const y = plotTop + plotH - (v / max) * plotH * 0.9;
        if (!started) { ctx.moveTo(x, fill ? plotTop + plotH : y); if (fill) ctx.lineTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      if (fill) {
        ctx.lineTo(Math.min(w, this._x(t[t.length - 1])), plotTop + plotH);
        ctx.closePath();
        ctx.fillStyle = color + "55"; ctx.fill();
      } else {
        ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.stroke();
      }
    };
    drawSeries(run, "#b28ae0", true);
    drawSeries(pop, "#59c15a", false);

    // task events (rewards) as small ticks along the bottom
    const rewards = ov.events?.rewards;
    if (rewards) {
      ctx.fillStyle = "#4cc2ff";
      for (const r of rewards) { const x = this._x(r); if (x >= 0 && x <= w) ctx.fillRect(x, plotTop + plotH - 4, 1, 4); }
    }

    // visible trace window
    const wx0 = this._x(this.window[0]), wx1 = this._x(this.window[1]);
    ctx.fillStyle = "#4cc2ff22";
    ctx.fillRect(wx0, plotTop, Math.max(2, wx1 - wx0), plotH);
    ctx.strokeStyle = "#4cc2ff88";
    ctx.strokeRect(wx0, plotTop, Math.max(2, wx1 - wx0), plotH);

    // bookmarks
    this._bmHits = [];
    for (const b of this.bookmarks) {
      const x = this._x(b.t);
      if (x < -5 || x > w + 5) continue;
      ctx.fillStyle = "#ffd84d";
      ctx.beginPath(); ctx.moveTo(x, bandH); ctx.lineTo(x + 7, bandH + 5); ctx.lineTo(x, bandH + 10); ctx.closePath(); ctx.fill();
      ctx.fillRect(x - 0.5, bandH, 1, plotH + 2);
      this._bmHits.push({ x, b });
    }

    // cursor
    const xc = this._x(this.time);
    ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(xc, 0); ctx.lineTo(xc, h - axisH); ctx.stroke();

    // axis ticks
    const [v0, v1] = this.view;
    const span = v1 - v0;
    const steps = [0.1, 0.5, 1, 5, 10, 30, 60, 120, 300, 600, 1200, 1800, 3600];
    const step = steps.find((s) => span / s <= w / 90) || 3600;
    ctx.fillStyle = "#8693a6"; ctx.font = "10px system-ui";
    for (let s = Math.ceil(v0 / step) * step; s <= v1; s += step) {
      const x = this._x(s);
      ctx.fillRect(x, h - axisH, 1, 3);
      const label = step >= 60 ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}` : `${+s.toFixed(1)} s`;
      ctx.fillText(label, x + 2, h - 3);
    }
  }

  _bind() {
    const c = this.canvas;
    let dragging = false;
    const tAt = (e) => this._t(e.clientX - c.getBoundingClientRect().left);
    c.addEventListener("pointerdown", (e) => {
      const x = e.clientX - c.getBoundingClientRect().left;
      const bm = (this._bmHits || []).find((m) => Math.abs(m.x - x) < 6 && e.offsetY < 34);
      if (bm) { this.onBookmarkClick?.(bm.b); return; }
      dragging = true;
      c.setPointerCapture(e.pointerId);
      this.onSeek?.(Math.max(0, Math.min(this.duration, tAt(e))));
    });
    c.addEventListener("pointermove", (e) => {
      if (dragging) this.onSeek?.(Math.max(0, Math.min(this.duration, tAt(e))));
      const x = e.clientX - c.getBoundingClientRect().left;
      const bm = (this._bmHits || []).find((m) => Math.abs(m.x - x) < 6);
      c.title = bm ? `${bm.b.label || "Bookmark"} · ${fmtTime(bm.b.t)}` : "Click or drag to move · scroll to zoom · double-click to reset";
    });
    c.addEventListener("pointerup", () => { dragging = false; });
    c.addEventListener("wheel", (e) => {
      if (!this.duration) return;
      e.preventDefault();
      const t = tAt(e);
      const [v0, v1] = this.view;
      const k = e.deltaY > 0 ? 1.3 : 1 / 1.3;
      let span = Math.min(this.duration, Math.max(2, (v1 - v0) * k));
      let s = t - ((t - v0) / (v1 - v0)) * span;
      s = Math.max(0, Math.min(this.duration - span, s));
      this.view = [s, s + span];
      this.draw();
    }, { passive: false });
    c.addEventListener("dblclick", () => { this.view = [0, this.duration || 1]; this.draw(); });
  }
}
