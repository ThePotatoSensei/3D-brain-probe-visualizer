// A small "screen" showing what the mouse saw at the time cursor: drifting and
// static gratings, Gabor patches, full-field flashes, natural images (when the
// file holds the pictures) or the stimulus name. The Allen screen covers about
// 120° × 75° of the visual field; drawn in degrees so spatial frequencies match.

import { h } from "./util.js?v=f7913d66e1";

const W = 192, H = 120, DEG_W = 120;
const PX_PER_DEG = W / DEG_W;

function lastStartBefore(starts, t) {
  let lo = 0, hi = starts.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (starts[m] <= t) lo = m + 1; else hi = m; }
  return lo - 1;
}

const pretty = (s) => String(s || "").replaceAll("_", " ");
const val = (cols, name, i, d = NaN) => { const v = cols[name]?.[i]; return Number.isFinite(v) ? v : d; };

export class StimulusView {
  constructor(el) {
    this.el = el;
    this.canvas = h("canvas", { width: W, height: H });
    this.caption = h("div", { class: "cap" });
    el.replaceChildren(this.canvas, this.caption);
    this.ctx = this.canvas.getContext("2d");
    this.img = this.ctx.createImageData(W, H);
    // shown as big as the window allows, keeping the screen's proportions
    new ResizeObserver(() => {
      const aw = Math.max(60, el.clientWidth - 8), ah = Math.max(34, el.clientHeight - this.caption.offsetHeight - 10);
      const k = Math.min(aw / W, ah / H);
      this.canvas.style.width = `${Math.round(W * k)}px`; this.canvas.style.height = `${Math.round(H * k)}px`;
    }).observe(el);
    this.data = null;
    this.status = "";
    this.last = null;
  }

  setStatus(text) { this.status = text; this.data = null; this.last = null; this._drawGrey(0.5); this.caption.textContent = text; }

  setData(d) {
    this.data = d;
    // natural images by name, and by position for tables that only give an index
    this.images = new Map();
    this.imageSets = [];
    for (const [set, list] of Object.entries(d.templates || {})) {
      this.imageSets.push({ set, list });
      for (const im of list) this.images.set(String(im.name), im);
    }
    this.last = null;
  }

  // the presentation on screen at time t (latest start among tables that are on)
  _current(t) {
    let best = null;
    for (const tb of this.data.tables) {
      const i = lastStartBefore(tb.starts, t);
      if (i < 0) continue;
      const stop = Number.isFinite(tb.stops?.[i]) ? tb.stops[i] : tb.starts[i + 1] ?? Infinity;
      if (t >= stop) continue;
      if (!best || tb.starts[i] > best.tb.starts[best.i]) best = { tb, i };
    }
    return best;
  }

  setTime(t) {
    if (!this.data || this.el.offsetParent === null) return; // not on screen
    const cur = this._current(t);
    if (!cur) {
      if (this.last !== "grey") { this._drawGrey(0.5); this.caption.textContent = "grey screen"; this.last = "grey"; }
      return;
    }
    const { tb, i } = cur, c = tb.cols;
    const kind = `${tb.table} ${c.stimulus_name?.[i] ?? ""}`.toLowerCase();
    const since = t - tb.starts[i];
    const key = `${tb.table}:${i}`;
    if (c.contrast_left || c.contrast_right) {
      // left/right contrast task (e.g. Steinmetz 2019): one patch on each side
      const cl = val(c, "contrast_left", i, 0), cr = val(c, "contrast_right", i, 0);
      if (this.last !== key) {
        this._drawTwoSided(cl, cr);
        const ch = val(c, "choice", i, NaN), fb = val(c, "feedback", i, NaN);
        const choice = !Number.isFinite(ch) ? "" : ch > 0 ? " · turned: left" : ch < 0 ? " · turned: right" : " · no turn";
        const outcome = !Number.isFinite(fb) ? "" : fb > 0 ? " · rewarded" : " · error (noise)";
        this.caption.textContent = `${pretty(tb.table)} · left ${Math.round(cl * 100)}% · right ${Math.round(cr * 100)}%${choice}${outcome}`;
      }
    } else if (/spontaneous/.test(kind)) {
      if (this.last !== key) { this._drawGrey(0.5); this.caption.textContent = "spontaneous · grey screen"; }
    } else if (/flash/.test(kind)) {
      if (this.last !== key) {
        const color = val(c, "color", i, 1);
        this._drawGrey(color > 0 ? 1 : 0);
        this.caption.textContent = `flash · ${color > 0 ? "white" : "black"}`;
      }
    } else if (/grating|gabor/.test(kind) && c.orientation) {
      const ori = val(c, "orientation", i, 0), sf = val(c, "spatial_frequency", i, 0.04), tf = val(c, "temporal_frequency", i, 0);
      const phase = val(c, "phase", i, 0), contrast = val(c, "contrast", i, 0.8);
      const gabor = /gabor/.test(kind);
      this._drawGrating({ ori, sf, tf, phase, contrast, since, gabor,
        x: val(c, "x_position", i, 0), y: val(c, "y_position", i, 0), size: val(c, "size", i, 20) });
      if (this.last !== key) {
        this.caption.textContent = [pretty(gabor ? "gabor" : tb.table), `${Math.round(ori)}°`, `${sf} cyc/°`,
          tf ? `${tf} Hz` : "still", gabor ? `at ${Math.round(val(c, "x_position", i, 0))}°, ${Math.round(val(c, "y_position", i, 0))}°` : `contrast ${contrast}`].join(" · ");
      }
    } else {
      // images and movies
      const name = c.image_name?.[i];
      const frame = val(c, "frame", i, val(c, "image_index", i, NaN));
      if (this.last !== key) {
        let im = name != null ? this.images.get(String(name)) : null;
        if (!im && Number.isFinite(frame) && this.imageSets.length === 1) im = this.imageSets[0].list[frame];
        if (im) this._drawImage(im); else this._drawGrey(0.5, true);
        const what = /movie/.test(kind) ? `${pretty(tb.table)} · frame ${Number.isFinite(frame) ? frame : "?"}`
          : name && name !== "nan" ? `${pretty(tb.table)} · ${name}` : `${pretty(tb.table)}${Number.isFinite(frame) ? ` · image ${frame}` : ""}`;
        this.caption.textContent = im ? what : `${what} (picture not in the file)`;
        if (/omitted/.test(String(name)) || c.omitted?.[i]) this.caption.textContent = `${pretty(tb.table)} · omitted (grey)`;
      }
    }
    this.last = key;
  }

  _drawGrey(v, hatch = false) {
    const d = this.img.data, g = Math.round(v * 255);
    for (let p = 0; p < W * H; p++) { d[p * 4] = d[p * 4 + 1] = d[p * 4 + 2] = g; d[p * 4 + 3] = 255; }
    this.ctx.putImageData(this.img, 0, 0);
    if (hatch) {
      this.ctx.strokeStyle = "#ffffff22";
      for (let x = -H; x < W; x += 12) { this.ctx.beginPath(); this.ctx.moveTo(x, H); this.ctx.lineTo(x + H, 0); this.ctx.stroke(); }
    }
  }

  _drawGrating({ ori, sf, tf, phase, contrast, since, gabor, x, y, size }) {
    const d = this.img.data;
    // Allen's stimuli come from PsychoPy: 0° = vertical bars, angles turn clockwise
    const th = (-ori * Math.PI) / 180, cs = Math.cos(th), sn = Math.sin(th);
    const drift = tf * since; // cycles moved since the onset
    const sigma = size / 4;
    for (let py = 0; py < H; py++) {
      const yd = (H / 2 - py) / PX_PER_DEG;
      for (let px = 0; px < W; px++) {
        const xd = (px - W / 2) / PX_PER_DEG;
        let a = contrast;
        if (gabor) {
          const dx = xd - x, dy = yd - y;
          a *= Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
        }
        const v = 0.5 + 0.5 * a * Math.sin(2 * Math.PI * (sf * (xd * cs + yd * sn) + phase - drift));
        const o = (py * W + px) * 4, g = Math.round(v * 255);
        d[o] = d[o + 1] = d[o + 2] = g; d[o + 3] = 255;
      }
    }
    this.ctx.putImageData(this.img, 0, 0);
  }

  // the task's three screens squeezed into one: a Gabor patch on the left and right
  _drawTwoSided(cl, cr) {
    const d = this.img.data, sigma = 9, sf = 0.1;
    for (let py = 0; py < H; py++) {
      const yd = (H / 2 - py) / PX_PER_DEG;
      for (let px = 0; px < W; px++) {
        const xd = (px - W / 2) / PX_PER_DEG;
        let v = 0.5;
        for (const [cx, c] of [[-35, cl], [35, cr]]) {
          if (!c) continue;
          const dx = xd - cx, g = Math.exp(-(dx * dx + yd * yd) / (2 * sigma * sigma));
          v += 0.5 * c * g * Math.sin(2 * Math.PI * sf * dx);
        }
        const o = (py * W + px) * 4, gv = Math.round(Math.min(1, Math.max(0, v)) * 255);
        d[o] = d[o + 1] = d[o + 2] = gv; d[o + 3] = 255;
      }
    }
    this.ctx.putImageData(this.img, 0, 0);
    this.ctx.fillStyle = "#00000055";
    this.ctx.fillRect(W / 2 - 0.5, 0, 1, H); // between the screens
  }

  _drawImage(im) {
    const d = this.img.data;
    for (let py = 0; py < H; py++) {
      const sy = Math.min(im.h - 1, Math.floor((py / H) * im.h));
      for (let px = 0; px < W; px++) {
        const sx = Math.min(im.w - 1, Math.floor((px / W) * im.w));
        const g = im.px[sy * im.w + sx], o = (py * W + px) * 4;
        d[o] = d[o + 1] = d[o + 2] = g; d[o + 3] = 255;
      }
    }
    this.ctx.putImageData(this.img, 0, 0);
  }
}
