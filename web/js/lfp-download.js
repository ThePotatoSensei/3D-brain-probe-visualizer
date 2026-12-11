// "Keep LFP on this device": choose probes, a stretch of time and channels, see
// the size, download. Stored LFP opens instantly and works offline; the rest
// keeps streaming from the Allen archive.

import { api } from "./api.js";
import { fmtBytes, h, toast } from "./util.js";

function fmtDur(sec) {
  if (sec < 90) return `${Math.round(sec)} s`;
  const m = Math.round(sec / 60);
  return m < 120 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const BYTES_PER_SAMPLE = 4; // float32 per channel per sample (+ 8 bytes of time, shared)

function parseTime(text) {
  const parts = String(text).trim().replace(",", ".").split(":").map(Number);
  if (!String(text).trim() || parts.some((x) => !Number.isFinite(x))) return null;
  return parts.reduce((acc, x) => acc * 60 + x, 0);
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
  let plan = null, job = null, timer = null;

  // ----- choices
  const state = {
    probes: new Set(), when: "around", minutes: 5, epochs: new Set(), from: "", to: "", channels: "brain",
  };
  const epochNames = [];
  const epochTotal = new Map();
  for (const e of meta.epochs) {
    if (!epochTotal.has(e.name)) { epochNames.push(e.name); epochTotal.set(e.name, 0); }
    epochTotal.set(e.name, epochTotal.get(e.name) + (e.stop - e.start));
  }

  function ranges() {
    const t = ctx.time();
    if (state.when === "around") return [[Math.max(0, t - state.minutes * 60), Math.min(D, t + state.minutes * 60)]];
    if (state.when === "all") return [[0, D]];
    if (state.when === "epochs") return mergeRanges(meta.epochs.filter((e) => state.epochs.has(e.name)).map((e) => [e.start, e.stop]));
    const a = parseTime(state.from), b = parseTime(state.to);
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

  function estimate() {
    const secs = ranges().reduce((s, [a, b]) => s + (b - a), 0);
    let bytes = 0;
    for (const p of plan.probes) {
      if (!state.probes.has(p.id) || !p.nch) continue;
      const c = channelsFor(p);
      const nch = c ? c.length : p.nch;
      bytes += secs * p.fs * (nch * BYTES_PER_SAMPLE + 8);
    }
    return { secs, bytes };
  }

  // ----- drawing
  const radio = (name, value, label, extra) => {
    const r = h("input", { type: "radio", name, value, checked: state[name] === value });
    r.addEventListener("change", () => { state[name] = value; render(); });
    return h("label", {}, r, label, extra || null);
  };

  async function render() {
    if (!plan) return;
    const rows = [h("b", {}, "Keep LFP on this device"),
      h("p", { class: "muted small" }, "Stored LFP shows instantly when you move in time and works offline. Anything not stored is still streamed while you watch.")];

    if (job) {
      const frac = job.total ? job.done / job.total : 0;
      rows.push(
        h("div", {}, job.status === "running" ? `Downloading… ${Math.round(frac * 100)}% · ${fmtBytes(job.bytes || 0)}` : job.status === "done" ? `Done · ${fmtBytes(job.bytes || 0)} stored${job.skipped ? ` (${job.skipped} parts were already here)` : ""}` : `Stopped${job.error ? `: ${job.error}` : ""}`),
        h("div", { class: "progress" }, h("div", { style: { width: `${Math.round(frac * 100)}%` } })));
      if (job.status === "running") rows.push(h("button", { class: "btn small", onclick: async () => { await api.cancelJob(job.id); } }, "Stop"));
      else rows.push(h("button", { class: "btn small", onclick: () => { job = null; render(); } }, "Download more"));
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
    const mins = h("input", { type: "number", min: 1, max: 600, value: state.minutes, style: { width: "64px" } });
    mins.addEventListener("change", () => { state.minutes = Math.max(1, +mins.value || 5); render(); });
    const epochBox = h("div", { class: "radio-group", style: { marginLeft: "22px" } });
    if (state.when === "epochs") {
      for (const name of epochNames) {
        const cb = h("input", { type: "checkbox", checked: state.epochs.has(name) });
        cb.addEventListener("change", () => { cb.checked ? state.epochs.add(name) : state.epochs.delete(name); render(); });
        epochBox.append(h("label", {}, cb, name.replaceAll("_", " "), h("span", { class: "muted" }, ` · ${fmtDur(epochTotal.get(name))}`)));
      }
    }
    const from = h("input", { type: "text", placeholder: "from 10:00", value: state.from, style: { width: "90px" } });
    const to = h("input", { type: "text", placeholder: "to 25:00", value: state.to, style: { width: "90px" } });
    from.addEventListener("change", () => { state.from = from.value; render(); });
    to.addEventListener("change", () => { state.to = to.value; render(); });
    rows.push(h("div", { class: "section-title" }, "Time"), h("div", { class: "radio-group" },
      radio("when", "around", "Around the cursor: ± ", h("span", {}, mins, " min")),
      radio("when", "epochs", "Stimulus blocks"), epochBox,
      radio("when", "range", "From / to ", h("span", { class: "row" }, from, to)),
      radio("when", "all", `Whole session (${fmtDur(D)})`)));

    // channels
    const nTrace = ctx.traceChannels().length;
    rows.push(h("div", { class: "section-title" }, "Channels"), h("div", { class: "radio-group" },
      radio("channels", "brain", "Only channels inside the brain"),
      radio("channels", "all", "All LFP channels"),
      radio("channels", "traces", `Only the channels in the traces (${nTrace})`)));

    // size
    const { secs, bytes } = estimate();
    let free = null;
    try { const e = await navigator.storage.estimate(); free = e.quota - e.usage; } catch { /* unknown */ }
    const tooBig = free != null && bytes > free * 0.9;
    rows.push(h("div", { class: tooBig ? "warn-text" : "" },
      `About ${fmtBytes(bytes)} for ${state.probes.size} probe${state.probes.size === 1 ? "" : "s"} × ${fmtDur(secs)}`,
      free != null ? h("span", { class: "muted" }, ` · ${fmtBytes(free)} free for this site`) : null));
    const go = h("button", { class: "btn primary", disabled: !state.probes.size || !secs || tooBig }, "Download");
    go.addEventListener("click", start);
    rows.push(h("div", { class: "row", style: { marginTop: "6px" } }, go));
    el.replaceChildren(...rows);
  }

  async function start() {
    const channels = {};
    for (const p of plan.probes) if (state.probes.has(p.id)) channels[p.id] = channelsFor(p);
    try {
      const r = await api.downloadLfp(ctx.ds, ctx.sid, { ranges: ranges(), channels });
      job = { id: r.job_id, status: "running", done: 0, total: 1 };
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
