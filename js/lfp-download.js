// "Keep LFP on this device": choose probes, a stretch of time and channels, see
// the size, download. Stored LFP opens instantly and works offline; the rest
// keeps streaming from the Allen archive.

import { track } from "./analytics.js?v=f7913d66e1";
import { api } from "./api.js?v=f7913d66e1";
import { fmtBytes, h, toast } from "./util.js?v=f7913d66e1";

function fmtDur(sec) {
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 600) {
    const m = Math.floor(Math.round(sec) / 60), s = Math.round(sec) % 60;
    return s ? `${m} min ${s} s` : `${m} min`;
  }
  const m = Math.round(sec / 60);
  return m < 120 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const BYTES_PER_SAMPLE = 4; // float32 per channel per sample (+ 8 bytes of time, shared)

const UNITS = { s: 1, min: 60, h: 3600 };

// "90" in the chosen unit, or a clock time "12:30" (min:s) / "1:02:30" (h:min:s), in seconds
function parseTime(text, unit = "min") {
  const t = String(text).trim().replace(",", ".");
  if (!t) return null;
  const parts = t.split(":").map(Number);
  if (parts.some((x) => !Number.isFinite(x) || x < 0)) return null;
  if (parts.length === 1) return parts[0] * (UNITS[unit] || 60);
  return parts.reduce((acc, x) => acc * 60 + x, 0);
}

function clock(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function mergeRanges(rs) {
  const s = rs.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}

// ctx: {ds, sid, meta, time, isOutside(i), traceChannels: [ids], onDone()}
export function lfpDownloadCard(ctx) {
  const { meta } = ctx;
  const D = meta.duration;
  const el = h("div", { class: "card lfp-dl" }, h("b", {}, "Keep LFP on this device"), h("div", { class: "muted" }, "Checking the probe files…"));
  let plan = null, job = null, timer = null, jobStart = 0, measuring = false;
  // the connection test downloads ~30 s of LFP: in the "What to download" window it waits
  // until a choice is changed, so just opening the window starts no download
  let touched = !ctx.embedded;
  const touch = () => { if (!touched) { touched = true; measure(); } };
  el.addEventListener("change", touch);
  el.addEventListener("input", touch);
  const estEl = h("div", { class: "lfp-est" });

  // ----- choices
  const state = {
    probes: new Set(), when: "around", around: 5, aroundUnit: "min", epochs: new Set(), from: "", to: "", unit: "min", channels: "brain",
  };
  const epochNames = [];
  const epochTotal = new Map();
  for (const e of meta.epochs) {
    if (!epochTotal.has(e.name)) { epochNames.push(e.name); epochTotal.set(e.name, 0); }
    epochTotal.set(e.name, epochTotal.get(e.name) + (e.stop - e.start));
  }

  function ranges() {
    const t = ctx.time();
    if (state.when === "around") {
      const r = state.around * UNITS[state.aroundUnit];
      return [[Math.max(0, t - r), Math.min(D, t + r)]];
    }
    if (state.when === "all") return [[0, D]];
    if (state.when === "epochs") return mergeRanges(meta.epochs.filter((e) => state.epochs.has(e.name)).map((e) => [e.start, e.stop]));
    const a = parseTime(state.from, state.unit), b = parseTime(state.to, state.unit);
    return a != null && b != null && b > a ? [[Math.max(0, a), Math.min(D, b)]] : [];
  }

  function channelsFor(p) {
    if (state.channels === "all") return null;
    const ch = meta.channels;
    const idx = new Map(ch.ids.map((id, i) => [id, i]));
    const lfpIds = p.ids.map(Number);
    if (state.channels === "brain") {
      const ok = lfpIds.filter((id) => idx.has(id) && !ctx.isOutside(idx.get(id)));
      return ok.length ? ok : lfpIds;
    }
    // channels picked for the traces: each one's nearest LFP channel on this probe
    const want = ctx.traceChannels().filter((id) => idx.has(id) && ch.probe_ids[idx.get(id)] === p.id);
    const set = new Set();
    for (const id of want) {
      let best = null, bd = Infinity;
      for (const c of lfpIds) {
        if (!idx.has(c)) continue;
        const d = Math.abs(ch.depth_index[idx.get(c)] - ch.depth_index[idx.get(id)]);
        if (d < bd) { bd = d; best = c; }
      }
      if (best != null) set.add(best);
    }
    return [...set];
  }

  // what the current choice means: size on the device, LFP still to fetch, time
  function estimate() {
    const B = plan.block_s;
    const ks = new Set();
    for (const [a, b] of ranges()) for (let k = Math.max(0, Math.floor(a / B)); k * B < b; k++) ks.add(k);
    const secs = ranges().reduce((s, [a, b]) => s + (b - a), 0);
    let bytes = 0, fetchSecs = 0, storedSecs = 0, n = 0;
    for (const p of plan.probes) {
      if (!state.probes.has(p.id) || !p.nch) continue;
      n++;
      const have = new Set(p.stored_ks || []);
      let missing = 0;
      for (const k of ks) if (!have.has(k)) missing++;
      const c = channelsFor(p);
      const nch = c ? c.length : p.nch;
      fetchSecs += missing * B;
      storedSecs += (ks.size - missing) * B;
      bytes += missing * B * p.fs * (nch * BYTES_PER_SAMPLE + 8);
    }
    const speed = plan.speed?.lfpPerSecond;
    const wait = speed ? fetchSecs / speed / Math.max(1, Math.min(4, Math.ceil(fetchSecs / 60))) : null; // four readers, 1-minute pieces
    return { secs, bytes, fetchSecs, storedSecs, wait, n, speed };
  }

  async function measure() {
    if (measuring || !plan || plan.speed) return;
    const p = plan.probes.find((x) => state.probes.has(x.id) && x.nch) || plan.probes.find((x) => x.nch);
    if (!p) return;
    measuring = true;
    updateEstimate();
    try { plan.speed = await api.measureLfp(ctx.ds, ctx.sid, p.id); } catch { plan.speed = null; }
    measuring = false;
    updateEstimate();
  }

  let free = null;
  navigator.storage?.estimate?.().then((e) => { free = e.quota - e.usage; updateEstimate(); }).catch(() => {});

  function updateEstimate() {
    if (!plan || job) return;
    const e = estimate();
    const tooBig = free != null && e.bytes > free * 0.9;
    const time = e.wait != null ? `about ${fmtDur(Math.max(1, e.wait))} to download` : measuring ? "measuring your connection…" : "";
    estEl.replaceChildren(
      h("div", { class: `big${tooBig ? " warn-text" : ""}` }, e.fetchSecs ? `≈ ${fmtBytes(e.bytes)} · ${time}` : e.secs ? "All of this is already on this device" : "Choose a stretch of time"),
      h("div", { class: "muted small" }, [
        `${e.n} probe${e.n === 1 ? "" : "s"} × ${fmtDur(e.secs)} of LFP`,
        e.storedSecs ? `${fmtDur(e.storedSecs / Math.max(1, e.n))} of it already stored` : null,
        e.speed ? `your connection: 1 min of LFP ≈ ${fmtDur(60 / e.speed)} per probe` : null,
        free != null ? `${fmtBytes(free)} free for this site` : null,
      ].filter(Boolean).join(" · ")),
      ...(tooBig ? [h("div", { class: "warn-text small" }, "Not enough free space: pick fewer probes, less time or fewer channels.")] : []));
    const go = el.querySelector(".lfp-go");
    if (go) go.disabled = !e.fetchSecs || tooBig;
  }

  // ----- drawing
  const radio = (name, value, label, extra) => {
    const r = h("input", { type: "radio", name, value, checked: state[name] === value });
    r.addEventListener("change", () => { state[name] = value; render(); });
    return h("label", {}, r, label, extra || null);
  };

  async function render() {
    if (!plan) return;
    const rows = ctx.embedded ? [] : [h("b", {}, "Keep LFP on this device"),
      h("p", { class: "muted small" }, "Stored LFP shows instantly when you move in time and works offline. Anything not stored is still streamed while you watch.")];

    if (job) {
      const frac = job.total ? job.done / job.total : 0;
      rows.push(
        h("div", {}, job.status === "running" ? `Downloading… ${Math.round(frac * 100)}% · ${fmtBytes(job.bytes || 0)}${timeLeft(frac)}${job.note ? ` · ${job.note}` : ""}` : job.status === "done" ? `Done · ${fmtBytes(job.bytes || 0)} stored${job.skipped ? ` (${job.skipped} parts were already here)` : ""}` : `Stopped${job.error ? `: ${job.error}` : ""}`),
        h("div", { class: "progress" }, h("div", { style: { width: `${Math.round(frac * 100)}%` } })));
      if (job.status === "running") rows.push(h("button", { class: "btn small", onclick: async () => { await api.cancelJob(job.id); } }, "Stop"));
      else {
        if (job.status === "error") rows.push(h("button", { class: "btn small primary", onclick: () => { job = null; start(); } }, "Try the missing part again"));
        rows.push(h("button", { class: "btn small", onclick: () => { job = null; render(); } }, "Download more"));
      }
      el.replaceChildren(...rows);
      return;
    }

    // probes
    const probeBox = h("div", { class: "radio-group" });
    for (const p of plan.probes) {
      const cb = h("input", { type: "checkbox", checked: state.probes.has(p.id), disabled: !p.nch });
      cb.addEventListener("change", () => { cb.checked ? state.probes.add(p.id) : state.probes.delete(p.id); render(); });
      const stored = p.stored.blocks ? ` · ${fmtDur(p.stored.seconds)} stored` : "";
      probeBox.append(h("label", {}, cb, p.name, h("span", { class: "muted" }, p.error ? ` · cannot read: ${p.error}` : ` · ${p.nch} LFP channels${stored}`)));
    }
    rows.push(h("div", { class: "section-title" }, "Probes"), probeBox);

    // time
    const unitSelect = (key, onChange) => {
      const sel = h("select", { class: "unit", "aria-label": "Unit" },
        ...[["s", "seconds"], ["min", "minutes"], ["h", "hours"]].map(([v, label]) => h("option", { value: v, selected: state[key] === v }, label)));
      sel.addEventListener("change", () => { state[key] = sel.value; onChange(); });
      return sel;
    };
    const mins = h("input", { type: "number", min: 0.1, step: "any", value: state.around, style: { width: "64px" } });
    mins.addEventListener("input", () => { state.around = Math.max(0.1, +mins.value || 1); updateEstimate(); });
    const epochBox = h("div", { class: "radio-group", style: { marginLeft: "22px" } });
    if (state.when === "epochs") {
      for (const name of epochNames) {
        const cb = h("input", { type: "checkbox", checked: state.epochs.has(name) });
        cb.addEventListener("change", () => { cb.checked ? state.epochs.add(name) : state.epochs.delete(name); render(); });
        epochBox.append(h("label", {}, cb, name.replaceAll("_", " "), h("span", { class: "muted" }, ` · ${fmtDur(epochTotal.get(name))}`)));
      }
    }
    const from = h("input", { type: "text", placeholder: "from", value: state.from, style: { width: "70px" }, "aria-label": "From" });
    const to = h("input", { type: "text", placeholder: "to", value: state.to, style: { width: "70px" }, "aria-label": "To" });
    // what the typed times mean, in clock time, so a wrong unit shows at once
    const rangeNote = h("div", { class: "muted range-note" });
    const showRange = () => {
      const a = parseTime(state.from, state.unit), b = parseTime(state.to, state.unit);
      if (!state.from.trim() && !state.to.trim()) rangeNote.textContent = `Times from the start of the session (0:00 to ${clock(D)}). Type a number in the unit chosen, or a time like 12:30.`;
      else if (a == null || b == null) rangeNote.textContent = "Type both times: a number, or a time like 12:30 (min:s) or 1:02:30.";
      else if (b <= a) rangeNote.textContent = `${clock(a)} to ${clock(b)}: the end must come after the start.`;
      else rangeNote.textContent = `= ${clock(Math.max(0, a))} to ${clock(Math.min(D, b))} of the session (${fmtDur(Math.min(D, b) - Math.max(0, a))})${b > D ? `; it ends at ${clock(D)}` : ""}`;
    };
    from.addEventListener("input", () => { state.from = from.value; showRange(); updateEstimate(); });
    to.addEventListener("input", () => { state.to = to.value; showRange(); updateEstimate(); });
    showRange();
    rows.push(h("div", { class: "section-title" }, "Time"), h("div", { class: "radio-group" },
      radio("when", "around", "Around the cursor: ± ", h("span", { class: "row" }, mins, unitSelect("aroundUnit", updateEstimate))),
      radio("when", "epochs", "Stimulus blocks"), epochBox,
      radio("when", "range", "From / to ", h("span", { class: "row" }, from, to, unitSelect("unit", () => { showRange(); updateEstimate(); }))),
      state.when === "range" ? rangeNote : null,
      radio("when", "all", `Whole session (${fmtDur(D)})`)));

    // channels
    const nTrace = ctx.traceChannels().length;
    rows.push(h("div", { class: "section-title" }, "Channels"), h("div", { class: "radio-group" },
      radio("channels", "brain", "Only channels inside the brain"),
      radio("channels", "all", "All LFP channels"),
      radio("channels", "traces", `Only the channels in the traces (${nTrace})`)));

    // live estimate
    const go = h("button", { class: "btn primary lfp-go" }, "Download LFP");
    go.addEventListener("click", start);
    rows.push(estEl, h("div", { class: "row", style: { marginTop: "6px" } }, go));
    el.replaceChildren(...rows);
    updateEstimate();
    if (touched) measure();
  }

  function timeLeft(frac) {
    const el2 = (Date.now() - jobStart) / 1000;
    if (frac < 0.03 || el2 < 3) return " · working out the time left…";
    return ` · about ${fmtDur(Math.max(1, (el2 / frac) * (1 - frac)))} left`;
  }

  async function start() {
    const channels = {};
    for (const p of plan.probes) if (state.probes.has(p.id)) channels[p.id] = channelsFor(p);
    try {
      const r = await api.downloadLfp(ctx.ds, ctx.sid, { ranges: ranges(), channels });
      track("lfp-download", "Downloaded LFP to the device");
      job = { id: r.job_id, status: "running", done: 0, total: 1 };
      jobStart = Date.now();
      render();
      timer = setInterval(poll, 800);
    } catch (e) { toast(`LFP download failed: ${e.message}`, "error"); }
  }

  async function poll() {
    if (!el.isConnected && job?.status !== "running") { clearInterval(timer); return; }
    try {
      job = await api.job(job.id);
      if (job.status !== "running") {
        clearInterval(timer);
        if (job.status === "done") toast(job.step === "stopped" ? "LFP download stopped" : "LFP stored on this device", "ok");
        else toast(`LFP download failed: ${job.error}`, "error");
        plan = await api.lfpPlan(ctx.ds, ctx.sid).catch(() => plan);
        ctx.onDone?.();
      }
      if (el.isConnected) render();
    } catch { clearInterval(timer); }
  }

  api.lfpPlan(ctx.ds, ctx.sid).then((p) => {
    plan = p;
    for (const x of p.probes) if (x.nch) state.probes.add(x.id);
    render();
  }).catch((e) => el.replaceChildren(h("b", {}, "Keep LFP on this device"), h("div", { class: "muted" }, `Could not read the probe files: ${e.message}`)));
  return el;
}
