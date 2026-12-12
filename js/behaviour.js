// "Behaviour" window: the mouse's eye with the pupil drawn at its measured size,
// running speed, and licks / rewards around the time cursor. Pupil size is shown
// relative to this session's typical range (2nd–98th percentile).

import { h } from "./util.js?v=f7913d66e1";

const W = 214, H = 120;

function valueAt(series, t) {
  if (!series || !series.t || series.t.length === 0) return null;
  const a = series.t;
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < t) lo = m + 1; else hi = m; }
  const i = Math.min(a.length - 1, lo);
  const j = i > 0 && Math.abs(a[i - 1] - t) < Math.abs(a[i] - t) ? i - 1 : i;
  return Math.abs(a[j] - t) < 0.5 ? series.y[j] : null; // nothing measured near this time
}

const near = (times, t, win) => {
  if (!times) return false;
  for (const x of times) if (x >= t - win && x <= t + 0.03) return true;
  return false;
};

export class BehaviourView {
  constructor(el) {
    this.el = el;
    this.canvas = h("canvas", { width: W * 2, height: H * 2 });
    this.caption = h("div", { class: "cap" });
    el.replaceChildren(this.canvas, this.caption);
    this.ctx = this.canvas.getContext("2d");
    this.last = null;
    // the drawing keeps its proportions and fills the window it is in
    new ResizeObserver(() => { if (this.last) this.draw(...this.last); }).observe(el);
  }

  // a message instead of the drawing (no session, no data)
  setNote(text) {
    this.canvas.hidden = !!text;
    if (text) { this.caption.textContent = text; this.last = null; }
  }

  _fit() {
    const dpr = window.devicePixelRatio || 1;
    const aw = Math.max(60, this.el.clientWidth - 8), ah = Math.max(34, this.el.clientHeight - this.caption.offsetHeight - 10);
    const k = Math.min(aw / W, ah / H);
    const cw = Math.round(W * k), ch = Math.round(H * k);
    if (this.canvas.width !== Math.round(cw * dpr) || this.canvas.height !== Math.round(ch * dpr)) {
      this.canvas.width = Math.round(cw * dpr); this.canvas.height = Math.round(ch * dpr);
      this.canvas.style.width = `${cw}px`; this.canvas.style.height = `${ch}px`;
    }
    this.ctx.setTransform(k * dpr, 0, 0, k * dpr, 0, 0);
  }

  // buf: the loader's trace buffer; range: [small, large] pupil of the session; runMax: running threshold
  draw(t, buf, range, runMax, runRange = null) {
    this.last = [t, buf, range, runMax, runRange];
    if (this.el.clientWidth) this._fit();
    const ctx = this.ctx;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#0b0e14"; ctx.fillRect(0, 0, W, H);
    const pupil = buf?.pupil ? valueAt(buf.pupil, t) : null;
    const speed = buf?.running ? valueAt(buf.running, t) : null;

    // eye
    const cx = 54, cy = 56, rx = 46, ry = 28, iris = 24;
    ctx.save();
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, 2 * Math.PI); ctx.clip();
    ctx.fillStyle = "#d9d4cc"; ctx.fillRect(cx - rx, cy - ry, 2 * rx, 2 * ry);
    const blink = buf?.pupil && pupil != null && !Number.isFinite(pupil);
    if (blink) {
      ctx.fillStyle = "#3a2f2a"; ctx.fillRect(cx - rx, cy - ry, 2 * rx, 2 * ry);
    } else {
      ctx.fillStyle = "#5b4636"; ctx.beginPath(); ctx.arc(cx, cy, iris, 0, 2 * Math.PI); ctx.fill();
      let frac = 0.5;
      if (Number.isFinite(pupil) && range && range[1] > range[0]) frac = Math.min(1, Math.max(0, (pupil - range[0]) / (range[1] - range[0])));
      const pr = iris * (0.25 + 0.65 * frac);
      ctx.fillStyle = Number.isFinite(pupil) ? "#050505" : "#2a2a2a";
      ctx.beginPath(); ctx.arc(cx, cy, pr, 0, 2 * Math.PI); ctx.fill();
      ctx.fillStyle = "#ffffffaa"; ctx.beginPath(); ctx.arc(cx - pr * 0.45, cy - pr * 0.45, Math.max(1.5, pr * 0.18), 0, 2 * Math.PI); ctx.fill();
    }
    ctx.restore();
    ctx.strokeStyle = "#8693a6"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, 2 * Math.PI); ctx.stroke();

    // running speed bar: forward up, backward down from the zero line, scaled to the
    // session's range (a small triangle when a value goes past the end)
    const bx = 124, by = 14, bw = 12, bh = 80;
    const top = Math.max(20, runMax * 3, runRange?.[1] ?? 0), bottom = Math.min(0, runRange?.[0] ?? 0);
    const span = top - bottom, yOf = (v) => by + bh * (top - Math.min(top, Math.max(bottom, v))) / span;
    const y0 = yOf(0);
    ctx.fillStyle = "#1e2838"; ctx.fillRect(bx, by, bw, bh);
    if (Number.isFinite(speed)) {
      const ys = yOf(speed);
      ctx.fillStyle = speed < 0 ? "#f78c6b" : speed > runMax ? "#b38bfa" : "#5d6b80";
      ctx.fillRect(bx, Math.min(ys, y0), bw, Math.max(1, Math.abs(ys - y0)));
      if (speed > top || speed < bottom) {
        ctx.fillStyle = "#ffffff";
        const yy = speed > top ? by - 1 : by + bh + 1, dir = speed > top ? -1 : 1;
        ctx.beginPath(); ctx.moveTo(bx + bw / 2, yy + 4 * dir); ctx.lineTo(bx - 1, yy); ctx.lineTo(bx + bw + 1, yy); ctx.fill();
      }
    }
    ctx.fillStyle = "#8693a6"; ctx.fillRect(bx - 3, y0, bw + 6, 1); // zero
    const ty = yOf(runMax || 5);
    ctx.strokeStyle = "#ff6b6b"; ctx.setLineDash([2, 2]); ctx.beginPath(); ctx.moveTo(bx - 3, ty); ctx.lineTo(bx + bw + 3, ty); ctx.stroke(); ctx.setLineDash([]);
    // value labels on the left: zero, the threshold and the top of the scale (cm/s)
    ctx.font = "8px system-ui"; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    ctx.fillStyle = "#8693a6"; ctx.fillText("0", bx - 5, y0);
    if (Math.abs(ty - y0) > 7) { ctx.fillStyle = "#ff8a8a"; ctx.fillText(`${+(runMax || 5).toFixed(1)}`, bx - 5, ty); }
    if (ty - by > 7) { ctx.fillStyle = "#8693a6"; ctx.fillText(`${Math.round(top)}`, bx - 5, by + 3); }
    if (bottom < 0 && by + bh - y0 > 7) { ctx.fillStyle = "#8693a6"; ctx.fillText(`${Math.round(bottom)}`, bx - 5, by + bh - 3); }
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#8693a6"; ctx.font = "9px system-ui"; ctx.textAlign = "center";
    ctx.fillText("run cm/s", bx + bw / 2, by + bh + 11);

    // licks and rewards (Visual Behavior)
    const ev = buf?.events || {};
    const lick = near(ev.licks, t, 0.15), reward = near(ev.rewards, t, 0.4);
    ctx.textAlign = "left"; ctx.font = "10px system-ui";
    ctx.fillStyle = lick ? "#ffd166" : "#3a4556"; ctx.beginPath(); ctx.arc(158, 30, 5, 0, 2 * Math.PI); ctx.fill();
    ctx.fillText("lick", 166, 34);
    ctx.fillStyle = reward ? "#4cc2ff" : "#3a4556"; ctx.beginPath(); ctx.arc(158, 52, 5, 0, 2 * Math.PI); ctx.fill();
    ctx.fillText("reward", 166, 56);

    const parts = [];
    if (buf?.pupil) parts.push(blink ? "pupil: blink" : Number.isFinite(pupil) ? `pupil ${pupil.toFixed(1)}` : "pupil: –");
    else parts.push("no eye tracking");
    parts.push(Number.isFinite(speed) ? `run ${speed.toFixed(1)} cm/s` : "run –");
    this.caption.textContent = parts.join(" · ");
    this.canvas.title = `Bar: running speed (up = forward, down = backward). Grey line: 0. Red dotted line: ${runMax} cm/s, above it the mouse counts as running.`;
    this.caption.title = range ? `Pupil size of this session: ${range[0].toFixed(1)} (small) to ${range[1].toFixed(1)} (large); the drawing is scaled to that range.` : "";
  }
}
