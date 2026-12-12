// "What to download": after a session's small info part is read, the user sees
// what the session's files on DANDI contain and chooses what to keep on this
// device: spike times (all or nothing) and LFP (probes, time, channels).
// Nothing large downloads before a choice is made.

import { api } from "./api.js?v=f7913d66e1";
import { lfpDownloadCard } from "./lfp-download.js?v=f7913d66e1";
import { $, fmtBytes, h } from "./util.js?v=f7913d66e1";

function fmtDur(sec) {
  if (!Number.isFinite(sec)) return "?";
  if (sec < 90) return `${Math.round(sec)} s`;
  const m = Math.round(sec / 60);
  return m < 120 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

let openDialog = null;

function closeDownloadPlan() {
  openDialog?.close();
}

// ctx: {ds, sid, meta, time(), isOutside(i), traceChannels(), onChange()}
export async function showDownloadPlan(ctx) {
  closeDownloadPlan();
  const back = h("div", { class: "modal-back" });
  const box = h("div", { class: "modal plan", role: "dialog", "aria-modal": "true", "aria-label": "What to download" });
  back.append(box);
  document.body.append(back);
  let timer = null, closed = false;
  const close = () => {
    if (closed) return;
    closed = true; clearInterval(timer); back.remove(); openDialog = null;
    document.removeEventListener("keydown", onKey);
    api.markPlanSeen(ctx.ds, ctx.sid).catch(() => {});
    ctx.onChange?.();
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  openDialog = { close };

  box.append(h("div", { class: "muted" }, "Reading what this session contains…"));
  let sz;
  try { sz = await api.sessionSizes(ctx.ds, ctx.sid); } catch (e) {
    box.replaceChildren(h("b", {}, "What to download"), h("div", { class: "notice error" }, `Could not read the session: ${e.message}`),
      h("button", { class: "btn", onclick: close }, "Close"));
    return;
  }
  if (closed) return;

  // the file sizes and the bar; drawn again when the probes' LFP files have been measured
  const top = h("div", {});
  const spikeStatus = h("span", { class: "plan-status" });
  const lfpStatus = h("span", { class: "plan-status" });
  function drawTop() {
    const pending = sz.lfp.some((p) => p.bytes == null);
    const lfpBytes = sz.lfp.reduce((t, p) => t + (p.bytes || 0), 0);
    const info = sz.infoBytes || 2e6;
    const rest = Math.max(0, sz.total - info - sz.spikes.bytes - lfpBytes);
    const parts = [
      { key: "info", name: "Session info", note: "probes, channels, behaviour, stimuli", bytes: info, color: "#4cc2ff", status: "on this device" },
      { key: "spikes", name: "Spike times", note: `${(sz.spikes.count / 1e6).toFixed(sz.spikes.count < 1e7 ? 1 : 0)} million spikes`, bytes: sz.spikes.bytes, color: "#b38bfa", status: "" },
      { key: "lfp", name: "LFP", note: sz.lfp.length ? `${sz.lfp.length} probe${sz.lfp.length === 1 ? "" : "s"} × ${fmtDur(Math.max(...sz.lfp.map((p) => p.seconds || 0)))}` : "none in these files", bytes: lfpBytes, color: "#7bd389", status: "" },
      { key: "rest", name: "Everything else", note: "raw 30 kHz recordings, video, extra tables: not used by this viewer, never downloaded", bytes: rest, color: "#3a4556", status: "not needed" },
    ];
    // proportions of the files, with a minimum width so small parts stay visible
    const bar = h("div", { class: "plan-bar" }, ...parts.filter((p) => p.bytes > 0).map((p) =>
      h("div", { class: "seg", title: `${p.name}: ${fmtBytes(p.bytes)}`, style: { flexGrow: String(Math.max(p.bytes / Math.max(1, sz.total), 0.015)), background: p.color } })));
    const legend = h("div", { class: "plan-legend" });
    for (const p of parts) {
      if (!p.bytes && p.key !== "lfp") continue;
      const size = p.key === "lfp" && pending ? "measuring…" : p.bytes ? `≈ ${fmtBytes(p.bytes)}` : "–";
      legend.append(h("div", { class: "pl-row" },
        h("span", { class: "dot", style: { background: p.color } }),
        h("span", { class: "pl-name" }, p.name),
        h("span", { class: "pl-size" }, size),
        h("span", { class: "pl-note" }, p.note),
        p.key === "spikes" ? spikeStatus : p.key === "lfp" ? lfpStatus : h("span", { class: "plan-status" }, p.status)));
    }
    top.replaceChildren(
      h("p", { class: "plan-intro" },
        `The files of this session on DANDI are ${fmtBytes(sz.total)}. Only the session info (${fmtBytes(info)}) has been downloaded, so you can already look around.${!pending && rest > sz.total / 2 ? ` Most of the files (${fmtBytes(rest)}) are raw recordings this viewer does not use.` : ""} Choose below what else to keep on this device: nothing else downloads until you do.`),
      bar, legend);
  }
  drawTop();
  if (sz.lfp.some((p) => !p.measured)) {
    api.sessionSizes(ctx.ds, ctx.sid, { measure: true }).then((s2) => { if (!closed) { sz.lfp = s2.lfp; drawTop(); } }).catch(() => {});
  }

  // spike times: all or nothing (in the files they are stored neuron by neuron, not by time)
  const spikeBox = h("div", { class: "plan-section" });
  async function renderSpikes() {
    let s = sz.spikes;
    try { s = (await api.sessionSizes(ctx.ds, ctx.sid)).spikes; sz.spikes = s; } catch { /* keep */ }
    const pct = Math.round((s.fraction || 0) * 100);
    spikeStatus.textContent = s.complete ? "on this device" : s.wanted ? `downloading ${pct}%` : pct ? `${pct}% here, paused` : "not downloaded";
    spikeStatus.className = `plan-status ${s.complete ? "ok" : s.wanted ? "busy" : ""}`;
    const btn = s.complete ? h("span", { class: "badge" }, "on this device")
      : s.wanted ? h("button", { class: "btn small", onclick: async () => { await api.setSpikes(ctx.ds, ctx.sid, false); renderSpikes(); ctx.onChange?.(); } }, "Pause")
        : h("button", { class: "btn primary", onclick: async () => { await api.setSpikes(ctx.ds, ctx.sid, true); renderSpikes(); ctx.onChange?.(); } },
          `Download spike times (≈ ${fmtBytes(s.bytes)})`);
    spikeBox.replaceChildren(
      h("div", { class: "plan-h" }, "Spike times", h("span", { class: "muted" }, " · for neurons, rasters and firing rates")),
      h("p", { class: "muted small" }, "These come as one piece: the files store them neuron by neuron, so a part of the session cannot be fetched on its own. Without them you still see probes, LFP, behaviour and stimuli."),
      s.wanted && !s.complete ? h("div", { class: "progress" }, h("div", { style: { width: `${pct}%` } })) : "",
      h("div", { class: "row", style: { marginTop: "6px" } }, btn));
  }

  // LFP: probes, time, channels (the existing chooser)
  const lfpBox = h("div", { class: "plan-section" });
  if (sz.lfp.length) {
    lfpStatus.textContent = (() => {
      const secs = sz.lfp.reduce((t, p) => t + (p.stored?.seconds || 0), 0);
      return secs ? `${fmtDur(secs / sz.lfp.length)} per probe here` : "streamed while you watch";
    })();
    lfpBox.append(
      h("div", { class: "plan-h" }, "LFP", h("span", { class: "muted" }, " · choose probes, a stretch of time and channels")),
      h("p", { class: "muted small" }, "LFP you do not download is read from DANDI while you watch, which can be slow and choppy. Download the part you want to look at for smooth playback (it then also works offline). On this device it takes more space than in the file (it is kept uncompressed, ready to draw)."),
      lfpDownloadCard({ ds: ctx.ds, sid: ctx.sid, meta: ctx.meta, time: ctx.time, isOutside: ctx.isOutside, traceChannels: ctx.traceChannels, onDone: () => ctx.onChange?.(), embedded: true }));
  } else {
    lfpStatus.textContent = "";
    lfpBox.append(h("div", { class: "plan-h" }, "LFP"), h("p", { class: "muted small" }, "This dataset's files used here have no LFP."));
  }

  box.replaceChildren(
    h("div", { class: "plan-head" },
      h("div", {}, h("div", { class: "plan-title" }, "What to download"), h("div", { class: "muted" }, ctx.meta.label)),
      h("button", { class: "fp-close", title: "Close", "aria-label": "Close", onclick: close }, "✕")),
    top, spikeBox, lfpBox,
    h("div", { class: "plan-foot" },
      h("span", { class: "muted small" }, "You can come back here any time: Sessions tab → “What to download”."),
      h("button", { class: "btn", onclick: close }, "Done")));
  renderSpikes();
  timer = setInterval(() => { if (sz.spikes.wanted && !sz.spikes.complete) renderSpikes(); }, 2000);
  $(".modal.plan .btn.primary")?.focus();
}

export function planSummary(sz) {
  if (!sz) return "";
  const s = sz.spikes.complete ? "spikes here" : sz.spikes.wanted ? `spikes ${Math.round(sz.spikes.fraction * 100)}%` : "spikes not downloaded";
  const secs = sz.lfp.reduce((t, p) => t + (p.stored?.seconds || 0), 0);
  const l = sz.lfp.length ? (secs ? `LFP ${fmtDur(secs / sz.lfp.length)} per probe here` : "LFP streamed") : "";
  return [s, l].filter(Boolean).join(" · ");
}

