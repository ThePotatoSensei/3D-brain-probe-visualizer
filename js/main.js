import { api, ApiError, backendKind, dec, supports } from "./api.js?v=f7913d66e1";
import { Brain3D, fromScene } from "./brain3d.js?v=f7913d66e1";
import { cssGradient, PROBE_COLORS } from "./colormaps.js?v=f7913d66e1";
import { DataLoader } from "./data.js?v=f7913d66e1";
import { Dock } from "./dock.js?v=f7913d66e1";
import { downloadState, fetchPiece } from "./downloads.js?v=f7913d66e1";
import { SettingsPanel } from "./settings.js?v=f7913d66e1";
import { countVisit, track } from "./analytics.js?v=f7913d66e1";
import { Sidebar } from "./sidebar.js?v=f7913d66e1";
import { BehaviourView } from "./behaviour.js?v=f7913d66e1";
import { StimulusView } from "./stimulus.js?v=f7913d66e1";
import { partInfo } from "./tasks.js?v=f7913d66e1";
import { showDownloadPlan } from "./download-plan.js?v=f7913d66e1";
import { DEFAULT_SELECTION, DEFAULT_SETTINGS, selectedChannels, storage, store } from "./store.js?v=f7913d66e1";
import { Timeline } from "./timeline.js?v=f7913d66e1";
import { PALETTE, TracePanel } from "./traces.js?v=f7913d66e1";
import { $, debounce, downloadJSON, fmtBytes, fmtNum, fmtTime, h, toast } from "./util.js?v=f7913d66e1";

// ------------------------------------------------------------------ views
const tooltip = $("#tooltip");
document.body.append(tooltip, $("#pick-menu")); // above all windows, floating ones too
const brain = new Brain3D($("#view3d"), {
  onPick: (hit, e) => showPickMenu(hit, e),
  onHover: (hit, e) => showTooltip(hit, e),
});
const traces = new TracePanel($("#trace-rows"), {
  ruler: $("#trace-ruler"),
  onSeek: (t) => seek(t, { pause: true }),
  onZoom: (k) => store.setting("traceWindow", Math.min(60, Math.max(0.25, +(store.get("settings").traceWindow * k).toFixed(2)))),
});
const timeline = new Timeline($("#timeline"), {
  onSeek: (t) => seek(t, { pause: true }),
  onBookmarkClick: (b) => seek(b.t, { pause: true }),
});
const loader = new DataLoader({
  onTraces: (buf) => { traces.runningRange = store.get("session")?.meta.running_range || null; traces.setBuffer(buf); updateTraceRows(); autoFetchLfp(buf.missing); updateBehaviour(); },
  onActivity: (act) => { brain.setActivity(act); renderLegend(); autoFetchLfp(act.missing); maybeRefreshOverview(act.spikes); },
  onError: (e) => { noteError(`data: ${e.message}`); toast(`Loading data failed: ${e.message}`, "error"); },
});
const sidebar = new Sidebar({
  openSession: (ds, id, opts) => openSession(ds, id, opts),
  closeSession: () => closeSession(),
  seek: (t) => seek(t, { pause: true }),
  addBookmark: (label) => addBookmark(label),
  isOutside: (i) => brain.isOutside(i),
  toggleHidden: (kind, ids, hide) => toggleHidden(kind, ids, hide),
});
new SettingsPanel({
  getAreas: () => brain.areaMeshes(),
  onPresetSave: () => savePreset(),
  onPresetLoad: () => $("#preset-file").click(),
  onDiagnostics: () => copyDiagnostics(),
});

// ------------------------------------------------------------------ diagnostics
const recentErrors = [];
const noteError = (m) => { recentErrors.push(`${new Date().toISOString().slice(11, 19)} ${m}`); if (recentErrors.length > 20) recentErrors.shift(); };
window.addEventListener("error", (e) => noteError(e.message));
window.addEventListener("unhandledrejection", (e) => noteError(String(e.reason?.message || e.reason)));

async function copyDiagnostics() {
  track("diagnostics", "Copied diagnostics");
  const s = store.get("session");
  const out = { page: location.href.split("?")[0], when: new Date().toISOString(), browser: navigator.userAgent, backend: await backendKind().catch(() => "?") };
  if (s) {
    const m = s.meta, ch = m.channels;
    out.session = { dataset: s.dataset, id: s.id, label: m.label, duration: m.duration, time: store.get("time"), spikes: loader.activity?.spikes || null };
    if (m.read_warnings?.length) out.session.read_warnings = m.read_warnings;
    out.probes = m.probes.map((p) => {
      const idx = ch.ids.map((_, i) => i).filter((i) => ch.probe_ids[i] === p.id);
      const range = (a) => { const v = idx.map((i) => a?.[i]).filter((x) => Number.isFinite(x)); return v.length ? [Math.round(Math.min(...v)), Math.round(Math.max(...v)), v.length] : null; };
      const ax = brain.probeAxes?.get(p.id);
      const areas = {};
      for (const i of idx) { const a = ch.areas[i] || "(none)"; areas[a] = (areas[a] || 0) + 1; }
      return {
        name: p.name, id: p.id, channels: idx.length, lfp: p.lfp, lfp_channels: p.lfp_channels?.length ?? null,
        ap: range(ch.ap), dv: range(ch.dv), lr: range(ch.lr), vertical: range(ch.vertical),
        fit: brain.probeFit?.get(p.id) || null, outside: idx.filter((i) => brain.isOutside(i)).length,
        tip: ax && fromScene(ax.tip), entry: ax && fromScene(ax.entry), top: ax && fromScene(ax.top), areas,
      };
    });
    // probes that meet: where, and the channels of each probe closest to that spot (raw Allen coordinates)
    out.closeProbes = brain.probeClashes().map((c) => {
      const near = (pid) => ch.ids.map((_, i) => i).filter((i) => ch.probe_ids[i] === pid)
        .map((i) => ({ i, d: Math.hypot((ch.ap[i] ?? NaN) - c.at.ap, (ch.dv[i] ?? NaN) - c.at.dv, (ch.lr[i] ?? NaN) - c.at.lr) }))
        .sort((x, y) => (Number.isFinite(x.d) ? x.d : 1e9) - (Number.isFinite(y.d) ? y.d : 1e9)).slice(0, 4)
        .map(({ i, d }) => ({ id: ch.ids[i], depth: ch.depth_index[i], vertical: ch.vertical?.[i] ?? null, ap: ch.ap[i], dv: ch.dv[i], lr: ch.lr[i], area: ch.areas[i], um: Math.round(d) }));
      return { a: c.a, b: c.b, um: Math.round(c.dist * 1000), at: c.at, channelsA: near(c.a), channelsB: near(c.b) };
    });
    const f = loader.fast, lb = loader.lfpBuf;
    out.traces = {
      window: traceWindow(), rows: traceChannels(),
      spikes: f ? { t0: f.t0, t1: f.t1, channels: [...f.chSpikes].map(([c, v]) => ({ c, units: v.unitIds.length, spikes: v.times.length, first: v.times[0] ?? null, last: v.times[v.times.length - 1] ?? null, loading: v.loading })) } : null,
      lfp: lb ? { t0: lb.t0, t1: lb.t1, channels: [...lb.lfp].map(([c, v]) => ({ c, from: v.source, samples: v.t.length })), missing: lb.missing } : null,
      lfpPending: !!loader._lPending,
    };
    try { out.storage = await (await import("./browser/backend.js?v=f7913d66e1")).debugState(); } catch { /* server backend */ }
    try {
      const d = await api.stimulus(s.dataset, s.id);
      out.stimulusTables = d.tables.map((tb) => ({ table: tb.table, n: tb.starts.length, columns: tb.columns || Object.keys(tb.cols),
        example: Object.fromEntries(Object.entries(tb.cols).map(([k, v]) => [k, v[0]])) }));
    } catch { /* not available */ }
  }
  out.errors = recentErrors;
  const text = JSON.stringify(out, null, 1);
  let copied = false;
  try { await navigator.clipboard.writeText(text); copied = true; } catch { /* not allowed */ }
  // also show it, in case copying is blocked
  const box = h("textarea", { readonly: true, style: { width: "100%", height: "260px", fontFamily: "var(--mono)", fontSize: "11px" } });
  box.value = text;
  const dlg = h("div", { class: "card diag" },
    h("div", { class: "row between" }, h("b", {}, copied ? "Diagnostics copied: paste them in the chat" : "Diagnostics: select all and copy"),
      h("button", { class: "btn small ghost", onclick: () => dlg.remove() }, "Close")), box);
  document.body.append(dlg);
  box.select();
}

// ------------------------------------------------------------------ helpers
function duration() { return store.get("session")?.meta.duration || 0; }

function traceWindow() {
  const w = store.get("settings").traceWindow, D = duration(), t = store.get("time");
  if (!D) return [0, w];
  const s = Math.max(0, Math.min(D - w, t - w / 2));
  return [s, Math.min(D, s + w)];
}

function seek(t, { pause = false } = {}) {
  const D = duration();
  if (!D) return;
  const patch = { time: Math.max(0, Math.min(D, t)) };
  if (pause) patch.playing = false;
  store.set(patch);
}

function pickChannel(id) {
  const target = store.get("linkSelection") ? "both" : store.get("editTarget");
  const keys = target === "both" ? ["sel3d", "selTraces"] : target === "3d" ? ["sel3d"] : ["selTraces"];
  const patch = {};
  const meta = store.get("session")?.meta;
  for (const k of keys) {
    const sel = store.get(k);
    // start a custom set from nothing, so a click picks exactly that channel
    const set = new Set(sel.mode === "custom" ? sel.custom : []);
    set.has(id) ? set.delete(id) : set.add(id);
    patch[k] = { ...sel, mode: "custom", custom: [...set] };
  }
  store.set(patch);
  const i = meta.channels.ids.indexOf(id);
  toast(`${patch[keys[0]].custom.includes(id) ? "Added" : "Removed"} channel #${meta.channels.depth_index[i]} (${meta.channels.areas[i] || "no area"})`);
}

// ------------------------------------------------------------------ show / hide in 3D
const EMPTY_HIDDEN = { probes: [], channels: [], units: [] };

function toggleHidden(kind, ids, hide) {
  const cur = store.get("hidden3d");
  const set = new Set(cur[kind]);
  for (const id of [].concat(ids)) (hide ?? !set.has(id)) ? set.add(id) : set.delete(id);
  store.set({ hidden3d: { ...cur, [kind]: [...set] } });
}

function inTraces(id) {
  const s = store.get("session");
  return !!s && selectedChannels(store.get("selTraces"), s.meta).includes(id) && store.get("selTraces").mode === "custom";
}

// tap / click on a dot: what it is, plus quick actions
function showPickMenu(hit, e) {
  const meta = store.get("session")?.meta;
  const menu = $("#pick-menu");
  tooltip.hidden = true;
  if (!hit || !meta) { menu.hidden = true; return; }
  const ch = meta.channels;
  const chId = hit.kind === "unit" ? hit.channelId : hit.id;
  const i = ch.ids.indexOf(chId);
  const probe = meta.probes.find((p) => p.id === ch.probe_ids[i]);
  const nUnits = meta.units.channel_ids.filter((c) => c === chId).length;
  const close = () => { menu.hidden = true; };
  const btn = (label, fn, cls = "btn small") => h("button", { class: cls, onclick: () => { fn(); close(); } }, label);
  const traceBtn = btn(inTraces(chId) ? "Remove its traces" : "Show its traces", () => pickChannel(chId), "btn small primary");
  const parts = [h("button", { class: "btn icon ghost close", title: "Close", onclick: close }, "✕")];
  if (hit.kind === "unit") {
    const u = meta.units, k = hit.index;
    parts.push(
      h("b", {}, `Neuron ${u.ids[k]}`),
      h("div", { class: "muted" }, `${u.areas[k] || "no area"} · ${probe?.name} #${ch.depth_index[i]} · ${fmtNum(u.mean_rate[k])} spikes/s on average${u.good[k] ? "" : " · low quality"}`),
      h("div", { class: "row wrap" }, traceBtn,
        btn("Hide this neuron", () => toggleHidden("units", u.ids[k], true)),
        btn("Hide its channel", () => toggleHidden("channels", chId, true))));
  } else {
    const v = brain.valueAt("channel", i);
    parts.push(
      h("b", {}, `${probe?.name ?? "probe"} · channel #${ch.depth_index[i]}`),
      h("div", { class: "muted" }, `${ch.areas[i] || "no area"}${brain.isOutside(i) ? " · above the brain" : ""} · ${nUnits} neuron${nUnits === 1 ? "" : "s"}${v != null && Number.isFinite(v) ? ` · now ${fmtNum(v)} ${loader.activity?.label ?? ""}` : ""}`),
      h("div", { class: "row wrap" }, traceBtn,
        btn("Hide in 3D", () => toggleHidden("channels", chId, true)),
        btn("Only this probe", () => store.set({ hidden3d: { ...store.get("hidden3d"), probes: meta.probes.map((p) => p.id).filter((id) => id !== probe?.id) } }))));
  }
  menu.replaceChildren(...parts);
  menu.hidden = false;
  const r = $("#view3d").getBoundingClientRect();
  const w = Math.min(300, r.width - 16);
  menu.style.width = `${w}px`;
  // page coordinates (the menu sits above every window, floating ones included)
  menu.style.left = `${r.left + Math.max(8, Math.min(r.width - w - 8, e.clientX - r.left + 10))}px`;
  menu.style.top = `${r.top + Math.max(8, Math.min(r.height - 150, e.clientY - r.top + 10))}px`;
}

function showTooltip(hit, e) {
  if (!$("#pick-menu").hidden) { tooltip.hidden = true; return; }
  const meta = store.get("session")?.meta;
  if (!hit || !meta) { tooltip.hidden = true; return; }
  const a = loader.activity;
  // built as elements, not HTML: names come from the data files
  let lines;
  if (hit.kind === "channel") {
    const ch = meta.channels, i = hit.index;
    const probe = meta.probes.find((p) => p.id === ch.probe_ids[i]);
    const v = brain.valueAt("channel", i);
    lines = [
      h("b", {}, `${probe?.name ?? "probe"} · channel #${ch.depth_index[i]}`),
      `${ch.areas[i] || "no area"} · id ${ch.ids[i]}`,
      v != null && Number.isFinite(v) ? `${fmtNum(v)} ${a?.label ?? ""}` : "",
      h("span", { class: "muted" }, "click for options"),
    ];
  } else {
    const u = meta.units, k = hit.index;
    const v = brain.valueAt("unit", k);
    lines = [
      h("b", {}, `Neuron ${u.ids[k]}`),
      `${u.areas[k] || "no area"} · mean ${fmtNum(u.mean_rate[k])} spikes/s`,
      v != null && Number.isFinite(v) ? `now ${fmtNum(v)} spikes/s` : "",
      u.good[k] ? "quality ok" : h("span", { style: { color: "#ffb347" } }, "low quality"),
    ];
  }
  tooltip.replaceChildren(...lines.filter(Boolean).flatMap((x, j) => (j ? [h("br"), x] : [x])));
  tooltip.hidden = false;
  tooltip.style.left = `${Math.min(window.innerWidth - tooltip.offsetWidth - 8, e.clientX + 14)}px`;
  tooltip.style.top = `${e.clientY + 14}px`;
}

// ------------------------------------------------------------------ trace rows
let unitIdx = { meta: null, map: null };
function unitIndexOf(meta) {
  if (unitIdx.meta !== meta) unitIdx = { meta, map: new Map(meta.units.ids.map((u, k) => [u, k])) };
  return unitIdx.map;
}

// neurons near each channel (same ±2 channels as the trace rasters): {good, all}
let nearCache = { key: null, map: null };
function neuronsNear(meta) {
  const key = `${meta.dataset}/${meta.session_id}`;
  if (nearCache.key === key) return nearCache.map;
  const ch = meta.channels, R = 2;
  const idx = new Map(ch.ids.map((id, i) => [id, i]));
  const byProbe = new Map(); // probe -> depth index -> {good, all}
  meta.units.channel_ids.forEach((c, k) => {
    const i = idx.get(c);
    if (i === undefined) return;
    const p = ch.probe_ids[i];
    if (!byProbe.has(p)) byProbe.set(p, new Map());
    const m = byProbe.get(p), d = ch.depth_index[i];
    const e = m.get(d) || { good: 0, all: 0 };
    e.all++; if (!meta.units.good || meta.units.good[k]) e.good++;
    m.set(d, e);
  });
  const map = new Map();
  ch.ids.forEach((id, i) => {
    const m = byProbe.get(ch.probe_ids[i]);
    let good = 0, all = 0;
    if (m) for (let d = ch.depth_index[i] - R; d <= ch.depth_index[i] + R; d++) { const e = m.get(d); if (e) { good += e.good; all += e.all; } }
    map.set(id, { good, all });
  });
  nearCache = { key, map };
  return map;
}

// Channel rows in the trace panel: [{id, lfpId}], one row per selected channel.
// lfpId is the channel whose LFP is drawn (the nearest recorded one when this
// channel has no LFP of its own).
function traceChannels() {
  const s = store.get("session");
  const rows = store.get("settings").rows;
  if (!s || !(rows.lfp || rows.channelSpikes)) return [];
  const meta = s.meta, ch = meta.channels;
  const index = new Map(ch.ids.map((id, i) => [id, i]));
  // Allen LFP files keep only some sites: swap a channel without LFP for the
  // nearest one on the same probe that has it
  const lfpSets = new Map(meta.probes.map((p) => [p.id, p.lfp_channels ? new Set(p.lfp_channels) : null]));
  const nearestWithLfp = (id) => {
    const i = index.get(id);
    const set = lfpSets.get(ch.probe_ids[i]);
    if (!set || set.has(id)) return id;
    let best = null, bd = Infinity;
    for (const c of set) {
      const j = index.get(c);
      if (j === undefined) continue;
      const d = Math.abs(ch.depth_index[j] - ch.depth_index[i]);
      if (d < bd) { bd = d; best = c; }
    }
    return best;
  };
  // the default "all channels" selection is sampled down to a few LFP rows, so
  // skip sites above the brain there; picked channels are always shown
  const sel = store.get("selTraces");
  let ids = [...new Set(selectedChannels(sel, meta).filter((id) => index.has(id)))]
    .filter((id) => sel.mode === "custom" || sel.mode === "channel" || !brain.isOutside(index.get(id)));
  const probeOrder = new Map(meta.probes.map((p, i) => [p.id, i]));
  ids.sort((a, b) => {
    const ia = index.get(a), ib = index.get(b);
    return (probeOrder.get(ch.probe_ids[ia]) - probeOrder.get(ch.probe_ids[ib])) || (ch.depth_index[ib] - ch.depth_index[ia]);
  });
  const max = store.get("settings").maxLfpRows;
  if (ids.length > max) {
    // spread over the selection; in each stretch take the channel with the most
    // neurons nearby (the middle one when none has any)
    const near = neuronsNear(meta), good = store.get("settings").goodOnly;
    const n = (id) => { const e = near.get(id); return e ? (good ? e.good : e.all) : 0; };
    const step = ids.length / max;
    ids = Array.from({ length: max }, (_, k) => {
      const a = Math.floor(k * step), b = Math.max(a + 1, Math.floor((k + 1) * step));
      let best = ids[Math.floor((a + b) / 2)];
      for (let j = a; j < b; j++) if (n(ids[j]) > n(best)) best = ids[j];
      return best;
    });
  }
  // probes without any LFP (e.g. Steinmetz 2019): spikes only
  const hasLfp = new Map(meta.probes.map((p) => [p.id, !!p.lfp]));
  return ids.map((id) => ({ id, lfpId: hasLfp.get(meta.channels.probe_ids[index.get(id)]) ? nearestWithLfp(id) : null }));
}

function popAreasForTraces() {
  const s = store.get("session");
  const st = store.get("settings");
  if (!s || !st.rows.pop || !st.maxPopRows) return [];
  const meta = s.meta, sel = store.get("selTraces");
  const ua = meta.unit_areas;
  const count = (a) => (st.goodOnly ? ua[a]?.good : ua[a]?.all) || 0;
  let areas;
  if (sel.mode === "area") areas = [sel.area];
  else {
    const ch = meta.channels, idx = new Map(ch.ids.map((id, i) => [id, i]));
    const set = new Set(selectedChannels(sel, meta).map((id) => ch.areas[idx.get(id)]).filter(Boolean));
    areas = [...set];
  }
  return areas.filter((a) => count(a) > 0).sort((a, b) => count(b) - count(a)).slice(0, st.maxPopRows);
}

function updateTraceRows() {
  const s = store.get("session");
  const st = store.get("settings");
  if (!s) { traces.setRows([], st); return; }
  const meta = s.meta, ch = meta.channels;
  const index = new Map(ch.ids.map((id, i) => [id, i]));
  const missing = new Map((loader.traces?.missing || []).flatMap((m) => m.channels.map((c) => [c, m])));
  const specs = [];
  let color = 0;
  for (const { id, lfpId } of traceChannels()) {
    const i = index.get(id);
    const probe = meta.probes.find((p) => p.id === ch.probe_ids[i]);
    const src = lfpId == null ? null : (loader.traces?.lfp.get(lfpId)?.source ?? lfpId);
    const via = st.rows.lfp && src != null && src !== id && index.has(src) ? ` (LFP from #${ch.depth_index[index.get(src)]})` : "";
    const sp = st.rows.channelSpikes ? loader.traces?.chSpikes?.get(id) : null;
    const nU = sp ? sp.unitIds.length : null;
    const span = loader.traces ? loader.traces.t1 - loader.traces.t0 : 0;
    // average over the whole session (a short window often holds no spike of a slow neuron),
    // and how many spikes are on screen
    let rate = "";
    if (sp && nU && !sp.loading) {
      const uIdx = unitIndexOf(meta);
      const rs = sp.unitIds.map((u) => meta.units.mean_rate?.[uIdx.get(u)]).filter(Number.isFinite);
      const avg = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
      const inView = sp.times.length;
      rate = avg != null ? ` (avg ${fmtNum(avg)} spikes/s${nU > 1 ? " each" : ""}; ${inView} spike${inView === 1 ? "" : "s"} in view)` : span > 0 ? ` (${fmtNum(inView / span / nU)} spikes/s each in view)` : "";
    }
    let none = "no neurons recorded here";
    if (nU === 0) {
      const e = neuronsNear(meta).get(id);
      if (st.goodOnly && e?.all) none = `no good-quality neurons here (${e.all} hidden by the quality filter)`;
    }
    const what = [st.rows.lfp && lfpId != null ? "LFP" : null, nU != null ? (nU ? `${nU} neuron${nU === 1 ? "" : "s"}${rate}` : none) : null].filter(Boolean).join(" + ");
    const sg = lfpId != null ? loader.traces?.spectro?.get(lfpId) : null;
    const [rw0, rw1] = traceWindow();
    const nRip = st.rows.ripples && sg ? sg.ripples.filter((r) => r.peak >= rw0 && r.peak <= rw1).length : 0;
    let note = st.rows.lfp && lfpId != null && missing.has(lfpId) ? lfpNote(missing.get(lfpId), probe?.name) : undefined;
    const lb = loader.lfpBuf, [vw0, vw1] = traceWindow();
    if (!note && st.rows.lfp && lfpId != null && loader.traces?.lfpLoading && !(lb && lb.t0 <= vw0 + 1e-6 && lb.t1 >= vw1 - 1e-6)) note = "Loading LFP…";
    if (!note && sp?.loading) note = loader.traces?.spikes?.wanted === false ? "Spike times not downloaded (choose in “What to download”)" : `Spike times still downloading (${Math.round((loader.traces?.spikes?.fraction || 0) * 100)}%)`;
    if (!note && st.rows.lfp && lfpId == null && !st.rows.channelSpikes) note = "No LFP recorded on this probe";
    specs.push({
      key: `ch-${id}`, kind: "lfp", channelId: id, lfpId: st.rows.lfp ? lfpId : null, unit: st.rows.lfp && lfpId != null ? "mV" : undefined,
      color: PALETTE[color++ % 2], spikes: !!st.rows.channelSpikes, nUnits: nU || 0,
      label: `${ch.areas[i] || "–"} · ${probe?.name} #${ch.depth_index[i]}${brain.isOutside(i) ? " (above the brain)" : ""} · ${what || "–"}${via}${nRip ? ` · ${nRip} ripple${nRip === 1 ? "" : "s"}` : ""}`,
      note, ripples: st.rows.ripples,
    });
    if (st.rows.spectro && sg) {
      const rj = sg.rejected, why = rj && (rj.running || rj.broadband)
        ? ` · not counted: ${[rj.running ? `${rj.running} while running` : null, rj.broadband ? `${rj.broadband} broadband (spikes)` : null].filter(Boolean).join(", ")}` : "";
      specs.push({ key: `sg-${id}`, kind: "spectro", channelId: id, lfpId, color: "#aab4c4", ripples: st.rows.ripples,
        label: `spectrogram · 2–300 Hz${st.rows.ripples ? ` · ripples: peak > 5 SD of ${sg.baselineS ?? "?"} s baseline, mouse below ${st.runThreshold} cm/s${why}` : ""}` });
    }
  }
  for (const area of popAreasForTraces()) {
    const n = st.goodOnly ? meta.unit_areas[area].good : meta.unit_areas[area].all;
    const pb = loader.traces?.pop.get(area);
    const sp = loader.traces?.spikes;
    const note = pb?.loading ? (sp?.wanted === false ? "Spike times not downloaded (choose in “What to download”)" : `Waiting for spike times (${Math.round((sp?.fraction || 0) * 100)}% downloaded)`)
      : sp && !sp.complete && pb?.of && pb.n < pb.of ? `${pb.n} of ${pb.of} neurons so far (spikes downloading)` : undefined;
    specs.push({ key: `pop-${area}`, kind: "pop", area, unit: "spikes/s", color: PALETTE[2 + (color++ % 2)], label: `${area} population firing rate (${n} neuron${n === 1 ? "" : "s"})`, note });
  }
  if (st.rows.running) specs.push({ key: "running", kind: "running", unit: "cm/s", color: PALETTE[4],
    label: `Running speed · red dotted line: ${st.runThreshold} cm/s, above it the mouse counts as running (set in Settings)` });
  if (st.rows.pupil && meta.has_pupil) specs.push({ key: "pupil", kind: "pupil", unit: "px", color: PALETTE[5], label: "Pupil diameter" });
  if (st.rows.stimulus) specs.push({ key: "stimulus", kind: "stimulus", color: "#dde4ee", label: "Visual stimulation" });
  if (st.rows.events && (meta.events.licks || meta.events.rewards)) specs.push({ key: "events", kind: "events", color: "#dde4ee", label: "Task" });
  traces.setRows(specs, st);
  brain.setTraceChannels(specs.filter((x) => x.kind === "lfp").map((x) => x.channelId));
  const [w0, w1] = traceWindow();
  traces.setWindow(w0, w1, store.get("time"));
}

function traceRequest() {
  const rows = store.get("settings").rows;
  const chans = traceChannels();
  const lfp = rows.lfp ? [...new Set(chans.map((c) => c.lfpId).filter((x) => x != null))] : [];
  return {
    lfp,
    spikeChannels: rows.channelSpikes ? chans.map((c) => c.id) : [],
    // spectrogram + ripple detection for the first few channels (it costs a bit)
    spectro: rows.spectro || rows.ripples ? lfp.slice(0, 6) : [],
    runMax: store.get("settings").runThreshold,
  };
}

function requestData() {
  const s = store.get("session");
  if (!s) return;
  const st = store.get("settings");
  const playing = store.get("playing");
  loader.ensureTraces({
    time: store.get("time"), window: traceWindow(), ...traceRequest(), areas: popAreasForTraces(),
    band: st.traceBand, goodOnly: st.goodOnly, playing, duration: s.meta.duration, width: $("#trace-rows").clientWidth || 800,
  });
  loader.ensureActivity({
    time: store.get("time"), mode: glowModeNow(), band: st.glowBand, goodOnly: st.goodOnly, bin: st.glowBin,
    spread: st.glowSpread, baseline: st.glowBaseline, nChannels: s.meta.channels.ids.length, nUnits: s.meta.units.ids.length,
    playing, duration: s.meta.duration,
    span: Math.min(60, Math.max(4, st.glowBin * 400, playing ? 10 * store.get("speed") : 4)),
  });
}

// LFP colouring only when the session has LFP; otherwise firing rate
function glowModeNow() {
  const s = store.get("session"), st = store.get("settings");
  return st.glowMode === "lfp" && s?.meta.probes.some((p) => p.lfp) ? "lfp" : "spikes";
}

// ------------------------------------------------------------------ legend & labels
function renderLegend() {
  const st = store.get("settings"), a = loader.activity;
  const el = $("#legend");
  if (!store.get("session")) { el.replaceChildren(); return; }
  const what = (glowModeNow() === "spikes" ? "Firing rate near each channel" : `LFP ${st.glowBand} power`) + (st.glowBaseline ? " (above baseline)" : "");
  const max = a ? a.ref / st.gain : null;
  const missing = a?.missing?.length ? h("div", { style: { color: "#ffb347", fontSize: "11px", marginTop: "4px" } },
    lfpLegendNote(a.missing)) : null;
  const sp = a?.spikes && !a.spikes.complete ? h("div", { style: { color: "#4cc2ff", fontSize: "11px", marginTop: "4px" } }, spikesNote(a.spikes)) : null;
  el.replaceChildren(...[
    h("div", {}, what),
    h("div", { class: "bar", style: { background: cssGradient(st.colormap) } }),
    h("div", { class: "ticks" }, h("span", {}, "0"), h("span", {}, max ? `${fmtNum(max)} ${a.label}` : "…")),
    missing, sp].filter(Boolean));
}

// probe list in the 3D view: eye to hide a probe, warning when two shanks run into each other
function renderProbeLegend() {
  const s = store.get("session");
  const el = $("#probe-legend");
  if (!s) { el.replaceChildren(); el.hidden = true; return; }
  el.hidden = false;
  const hidden = new Set(store.get("hidden3d")?.probes || []);
  const name = (id) => s.meta.probes.find((p) => p.id === id)?.name;
  const clashes = brain.probeClashes();
  el.replaceChildren(...s.meta.probes.map((p, i) => {
    const off = hidden.has(p.id);
    const eye = h("button", { class: `eye${off ? " off" : ""}`, title: off ? `Show ${p.name}` : `Hide ${p.name}` }, "👁");
    eye.addEventListener("click", () => toggleHidden("probes", p.id, !off));
    const mine = clashes.filter((c) => c.a === p.id || c.b === p.id);
    const warn = mine.length ? h("span", {
      class: "warn", title: mine.map((c) => `Passes ${Math.round(c.dist * 1000)} µm from ${name(c.a === p.id ? c.b : c.a)} (at AP ${c.at.ap}, DV ${c.at.dv}, LR ${c.at.lr} µm) in the Allen positions. Shanks are 70 µm wide, so the two would touch: one of the two placements is probably off`).join("\n"),
    }, "⚠") : null;
    return h("div", { class: off ? "off" : "" }, eye, h("span", { class: "name" }, p.name), warn,
      h("span", { class: "muted" }, p.lfp ? "LFP" : "no LFP"),
      h("span", { class: "swatch", style: { background: PROBE_COLORS[i % PROBE_COLORS.length] } }));
  }));
}

function updateReadout() {
  const s = store.get("session");
  const t = store.get("time");
  let epoch = "";
  if (s) epoch = s.meta.epochs.find((e) => t >= e.start && t < e.stop)?.name?.replaceAll("_", " ") || "";
  const chip = $("#phase-chip");
  chip.hidden = !epoch;
  if (epoch && chip.textContent !== epoch) {
    chip.textContent = epoch;
    const what = partInfo(epoch);
    chip.title = `Part of the session now: ${epoch}${what ? `\n${what}` : ""}\n(The Sessions tab lists all parts.)`;
  }
  $("#clock").textContent = s ? `${fmtTime(t)} / ${fmtTime(s.meta.duration)}` : "";
}

// ------------------------------------------------------------------ opening a session
let pendingOpen = null;
let loadingFor = null;

function showLoading(dataset, id) {
  loadingFor = { dataset, id };
  $("#empty3d").hidden = true;
  renderLoading();
}

function hideLoading() {
  loadingFor = null;
  if (!store.get("session")) $("#empty3d").hidden = false;
  renderLoading();
}

function renderLoading() {
  const el = $("#loading");
  if (!loadingFor) { el.hidden = true; return; }
  const st = downloadState(loadingFor.dataset, loadingFor.id, "session");
  const name = sidebar.sessions.get(loadingFor.dataset)?.find((x) => x.id === loadingFor.id)?.label || "session";
  el.hidden = false;
  el.replaceChildren(
    h("b", {}, loadingFor.dataset === "demo" ? `Loading ${name}…` : `Reading the info of ${name}…`),
    h("div", { class: "muted" }, [st?.step, st?.bytes ? `${fmtBytes(st.bytes)} so far` : ""].filter(Boolean).join(" · ") || "Starting"),
    h("div", { class: "progress indeterminate" }, h("div", {})),
    h("div", { class: "muted", style: { fontSize: "11px" } }, loadingFor.dataset === "demo"
      ? "It opens by itself when ready."
      : "Only the small info part (a few MB) is read now; it opens by itself when ready, and then you choose what else to download."));
}

function probeOfPiece(piece) {
  const meta = store.get("session")?.meta;
  const pid = +String(piece).replace("lfp_", "");
  return meta?.probes.find((p) => p.id === pid)?.name || "this probe";
}

function lfpNote(m, probeName) {
  if (m.permanent) return m.message;
  const s = store.get("session");
  const st = s && downloadState(s.dataset, s.id, m.piece);
  if (st && st.status !== "error") return `Downloading LFP for ${probeName}… ${st.bytes ? fmtBytes(st.bytes) : ""}`;
  if (st?.status === "error") return `LFP download failed: ${st.error}`;
  if (!store.get("settings").autoLfp) return `LFP for ${probeName} is not downloaded (automatic LFP download is off in Settings)`;
  return `Getting LFP for ${probeName}…`;
}

function lfpLegendNote(missing) {
  const s = store.get("session");
  const busy = missing.filter((m) => { const st = s && downloadState(s.dataset, s.id, m.piece); return st && st.status !== "error"; });
  if (busy.length) return `Downloading LFP for ${busy.map((m) => probeOfPiece(m.piece)).join(", ")}…`;
  return `No LFP yet for ${missing.map((m) => probeOfPiece(m.piece)).join(", ")}`;
}

// the timeline's firing-rate curve needs all spikes: reload it once they are in
let overviewDone = false;
function maybeRefreshOverview(spikes) {
  const s = store.get("session");
  if (!s || overviewDone || !spikes?.complete) return;
  overviewDone = true;
  api.overview(s.dataset, s.id).then((ov) => {
    ["t", "running", "pop_rate"].forEach((k) => { ov[k] = dec(ov[k]); });
    ov.events = Object.fromEntries(Object.entries(ov.events || {}).map(([k, v]) => [k, dec(v)]));
    const cur = store.get("session");
    if (cur && cur.dataset === s.dataset && cur.id === s.id) { cur.overview = ov; timeline.setOverview(ov); timeline.setState({ time: store.get("time"), window: traceWindow() }); }
  }).catch(() => {});
}

// "What to download" for the open session
function openPlan() {
  const s = store.get("session");
  if (!s) return;
  showDownloadPlan({
    ds: s.dataset, sid: s.id, meta: s.meta, time: () => store.get("time"),
    isOutside: (i) => brain.isOutside(i),
    traceChannels: () => selectedChannels(store.get("selTraces"), s.meta),
    onChange: () => { requestData(); sidebar._loadPieces?.({ quiet: true }); sidebar.renderSessions?.(); },
  });
}
window.addEventListener("brainviz:plan", openPlan);

function spikesNote(sp) {
  if (!sp || sp.complete) return "";
  if (sp.wanted === false) return "Spike times not downloaded (choose in “What to download”)";
  return `Spike times downloading: ${Math.round((sp.fraction || 0) * 100)}%${sp.persistent === false ? " (kept for this visit only)" : ""}`;
}

function autoFetchLfp(missing) {
  const s = store.get("session");
  if (!s || !missing?.length || !store.get("settings").autoLfp) return;
  for (const m of missing) {
    if (!String(m.piece).startsWith("lfp_") || m.permanent) continue;
    const st = downloadState(s.dataset, s.id, m.piece);
    if (st) continue; // already running, or failed: do not retry in a loop
    fetchPiece(s.dataset, s.id, m.piece)
      .then(() => {
        const cur = store.get("session");
        if (cur && cur.dataset === s.dataset && cur.id === s.id) openSession(s.dataset, s.id, { keepView: true });
        toast(`LFP for ${probeOfPiece(m.piece)} is ready`, "ok");
      })
      .catch((e) => toast(`LFP download failed: ${e.message}`, "error"));
  }
}

async function openSession(dataset, id, { keepView = false, retried = false } = {}) {
  const want = `${dataset}/${id}`;
  pendingOpen = want;
  // fetch the brain outline while the session info is read, so the brain appears with it
  if (!keepView) api.meshes(dataset, "").catch(() => {});
  let meta, overview;
  try {
    [meta, overview] = await Promise.all([api.meta(dataset, id), api.overview(dataset, id)]);
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && e.piece === "session" && retried) {
      toast("The session file was downloaded but could not be opened. Settings → Copy diagnostics, and send it to the developer.", "error");
      return;
    }
    if (e instanceof ApiError && e.status === 409 && e.piece === "session") {
      // not on this computer yet: download it, then open it by itself
      showLoading(dataset, id);
      try {
        await fetchPiece(dataset, id, "session");
      } catch (err) {
        hideLoading();
        toast(`Download failed: ${err.message}`, "error");
        return;
      }
      hideLoading();
      if (pendingOpen === want) return openSession(dataset, id, { keepView, retried: true });
      return;
    }
    toast(`Could not open session: ${e.message}`, "error");
    return;
  }
  if (pendingOpen !== want) return; // the user picked another session meanwhile
  ["t", "running", "pop_rate"].forEach((k) => { overview[k] = dec(overview[k]); });
  overview.events = Object.fromEntries(Object.entries(overview.events || {}).map(([k, v]) => [k, dec(v)]));
  const prev = store.get("session");
  const same = keepView && prev && prev.dataset === dataset && prev.id === id;
  loader.reset({ dataset, id });
  overviewDone = false;
  $("#empty3d").hidden = true;

  const patch = { session: { dataset, id, meta, overview } };
  if (meta.read_warnings?.length) {
    console.warn("parts of the session file could not be read:", meta.read_warnings);
    toast(`Opened, but some parts could not be read (${meta.read_warnings.map((w) => w.split(":")[0]).join(", ")}). Settings → Copy diagnostics has the details.`, "warn");
  }
  if (!same) {
    const firstStim = meta.epochs.find((e) => e.name !== "spontaneous");
    patch.time = firstStim ? Math.min(meta.duration, firstStim.start + 2) : 0;
    patch.playing = false;
    patch.sel3d = { ...DEFAULT_SELECTION };
    patch.selTraces = defaultTraceSelection(meta);
    patch.bookmarks = storage.get(`bookmarks:${dataset}/${id}`, []);
    patch.hidden3d = { ...EMPTY_HIDDEN, ...storage.get(`hidden:${dataset}/${id}`, {}) };
    $("#pick-menu").hidden = true;
    brain.setSession(meta);
  }
  store.set(patch);
  track(`open-${dataset}`, `Opened a session (${dataset.replaceAll("_", " ")})`);
  if (same) brain.meta = meta;
  setSessionTitle(meta);
  timeline.setOverview(overview);
  renderProbeLegend();
  buildJumpKinds();
  storage.set("last", { dataset, id });
  // the first time a session opens: ask what to download (nothing large starts before)
  if (!same && dataset !== "demo" && (await supports("sessionSizes"))) {
    api.planOf(dataset, id).then((plan) => { if (!plan?.seen && pendingOpen === want) openPlan(); }).catch(() => {});
  }
  if (!same) {
    try {
      const r = await api.meshes(dataset, Object.keys(meta.areas));
      brain.setMeshes(r.meshes, dec);
      renderProbeLegend(); // overlap check needs the brain surface
      if (r.missing.length && dataset !== "demo") {
        const real = r.missing.filter((m) => !/no mesh/.test(m.reason));
        if (real.length) toast(`Some brain meshes could not be loaded (${real.length}). They need internet the first time.`, "error");
      }
    } catch (e) {
      toast(`Brain meshes failed to load: ${e.message}`, "error");
    }
  }
  updateTraceRows();
  requestData();
  renderLegend();
}

function defaultTraceSelection(meta) {
  // like the classic figure: two hippocampal channels (pyramidal layer and below) if CA1 is there
  const ch = meta.channels;
  const ca1 = ch.ids.map((id, i) => i).filter((i) => ch.areas[i] === "CA1");
  if (ca1.length >= 2) {
    const probe = ch.probe_ids[ca1[0]];
    const same = ca1.filter((i) => ch.probe_ids[i] === probe).sort((a, b) => ch.depth_index[b] - ch.depth_index[a]);
    // the pyramidal layer is where the CA1 neurons are: the channel with the most of them
    const near = neuronsNear(meta), good = store.get("settings").goodOnly;
    const n = (i) => { const e = near.get(ch.ids[i]); return e ? (good ? e.good : e.all) : 0; };
    let pyr = same[Math.floor(same.length * 0.3)];
    for (const i of same) if (n(i) > n(pyr)) pyr = i;
    const hasLfp = meta.probes.find((p) => p.id === probe)?.lfp;
    // second row: with LFP, a channel ~150 µm deeper (stratum radiatum, where ripples' sharp waves show);
    // without LFP, the next most populated CA1 channel a little away
    let rad;
    if (hasLfp) rad = same.find((i) => ch.depth_index[pyr] - ch.depth_index[i] >= 15) ?? same[same.length - 1];
    else {
      const far = same.filter((i) => Math.abs(ch.depth_index[i] - ch.depth_index[pyr]) >= 6);
      rad = far.length ? far.reduce((b, i) => (n(i) > n(b) ? i : b), far[0]) : same[same.length - 1];
    }
    return { ...DEFAULT_SELECTION, mode: "custom", custom: [...new Set([ch.ids[pyr], ch.ids[rad]])] };
  }
  const first = meta.probes[0]?.id;
  const idx = ch.ids.map((_, i) => i).filter((i) => ch.probe_ids[i] === first && ch.areas[i]);
  const pick = [0.15, 0.45, 0.75].map((f) => ch.ids[idx[Math.floor(f * idx.length)]]).filter((x) => x != null);
  return { ...DEFAULT_SELECTION, mode: "custom", custom: [...new Set(pick)] };
}

function closeSession() {
  loader.reset(null);
  store.set({ session: null, playing: false, bookmarks: [], hidden3d: EMPTY_HIDDEN });
  $("#pick-menu").hidden = true;
  brain.setSession(null);
  brain.setMeshes([], dec);
  timeline.setOverview(null);
  $("#empty3d").hidden = false;
  setSessionTitle(null);
  renderProbeLegend();
  renderLegend();
  updateTraceRows();
  updateReadout();
}

// ------------------------------------------------------------------ bookmarks & jumps
function addBookmark(label = "") {
  if (!store.get("session")) return;
  const b = { id: Math.random().toString(36).slice(2, 9), t: store.get("time"), label };
  store.set({ bookmarks: [...store.get("bookmarks"), b] });
  toast(`Bookmarked ${fmtTime(b.t)}`);
}

const JUMP_LABELS = {
  stimulus_onsets: "Stimulus onsets", image_changes: "Image changes", rewards: "Rewards", licks: "Licks",
  epochs: "Session parts", bookmarks: "Bookmarks",
};

function buildJumpKinds() {
  const s = store.get("session");
  const sel = $("#jump-kind");
  const kinds = s ? [...Object.keys(s.overview.events).filter((k) => s.overview.events[k]?.length), "epochs", "bookmarks"] : [];
  sel.replaceChildren(...kinds.map((k) => h("option", { value: k, selected: store.get("jumpKind") === k }, JUMP_LABELS[k] || k)));
  if (kinds.length && !kinds.includes(store.get("jumpKind"))) store.set({ jumpKind: kinds[0] });
}

function jump(dir) {
  const s = store.get("session");
  if (!s) return;
  const kind = store.get("jumpKind");
  let times;
  if (kind === "epochs") times = s.meta.epochs.map((e) => e.start);
  else if (kind === "bookmarks") times = store.get("bookmarks").map((b) => b.t).sort((a, b) => a - b);
  else times = s.overview.events[kind] || [];
  const t = store.get("time");
  const eps = 1e-3;
  let target = null;
  if (dir > 0) { for (const x of times) if (x > t + eps) { target = x; break; } } else { for (let i = times.length - 1; i >= 0; i--) if (times[i] < t - eps) { target = times[i]; break; } }
  if (target == null) { toast("No more events in that direction"); return; }
  // land a little before the event so its response is visible
  seek(kind === "bookmarks" || kind === "epochs" ? target : target - 0.15 * store.get("settings").traceWindow, { pause: true });
}

// ------------------------------------------------------------------ presets
function savePreset() {
  track("preset-save", "Saved a preset");
  const s = store.get("session");
  const preset = {
    kind: "brainviz-preset", version: 1,
    session: s ? { dataset: s.dataset, id: s.id } : null,
    time: store.get("time"),
    settings: store.get("settings"),
    sel3d: store.get("sel3d"), selTraces: store.get("selTraces"),
    linkSelection: store.get("linkSelection"), editTarget: store.get("editTarget"),
    bookmarks: store.get("bookmarks"),
    camera: brain.cameraState(),
    layout: dock.api.toJSON(), // the windows' arrangement
  };
  downloadJSON(preset, `brainviz-preset${s ? `-${s.dataset}-${s.id}` : ""}.json`);
}

async function loadPreset(file) {
  track("preset-load", "Loaded a preset");
  let p;
  try { p = JSON.parse(await file.text()); } catch { toast("That file is not valid JSON", "error"); return; }
  if (p.kind !== "brainviz-preset") { toast("That file is not a brainviz preset", "error"); return; }
  if (p.layout && !dock.load(p.layout)) toast("The windows' arrangement in that file could not be used", "error");
  syncShowButtons();
  const settings = { ...structuredClone(DEFAULT_SETTINGS), ...(p.settings || {}) };
  settings.rows = { ...DEFAULT_SETTINGS.rows, ...(p.settings?.rows || {}) };
  // with an arrangement, its windows decide; older presets open them from their settings
  if (p.layout) for (const [id, w] of Object.entries(WINDOWS)) if (w.setting) settings[w.setting] = dock.has(id);
  store.set({ settings });
  if (p.session) {
    const cur = store.get("session");
    if (!cur || cur.dataset !== p.session.dataset || cur.id !== p.session.id) {
      store.set({ dataset: p.session.dataset });
      await openSession(p.session.dataset, p.session.id);
      if (!store.get("session") || store.get("session").id !== p.session.id) return;
    }
  }
  store.set({
    sel3d: p.sel3d || { ...DEFAULT_SELECTION }, selTraces: p.selTraces || { ...DEFAULT_SELECTION },
    linkSelection: !!p.linkSelection, editTarget: p.editTarget || "traces",
    bookmarks: p.bookmarks || store.get("bookmarks"),
  });
  if (p.time != null) seek(p.time, { pause: true });
  brain.setCameraState(p.camera);
  toast("Preset loaded", "ok");
}

// ------------------------------------------------------------------ store wiring
store.on(["time"], () => {
  if (loader.traces?.spectro?.size) updateTraceRows();
  const [w0, w1] = traceWindow();
  brain.setTime(store.get("time"));
  traces.setWindow(w0, w1, store.get("time"));
  timeline.setState({ time: store.get("time"), window: [w0, w1] });
  updateReadout();
  requestData();
});

store.on(["settings"], (state) => {
  brain.applySettings(state.settings);
  renderProbeLegend();
  updateTraceRows();
  requestData();
  renderLegend();
  timeline.setState({ window: traceWindow() });
  if (state.settings.scaleMode === "auto") traces.unlockScales();
  saveSettings();
});

let lastFocus = "";
store.on(["sel3d", "session"], () => {
  const s = store.get("session");
  const sel = store.get("sel3d");
  const ids = s && sel.mode !== "all" ? selectedChannels(sel, s.meta) : null;
  brain.setSelection(ids);
  // an area or probe choice: light up the area and turn the camera to it
  brain.setFocusArea(s && sel.mode === "area" ? sel.area : null);
  const key = s && (sel.mode === "area" || sel.mode === "probe") ? `${s.dataset}/${s.id}/${sel.mode}/${sel.mode === "area" ? sel.area : sel.probe}` : "";
  if (key && key !== lastFocus && ids?.length) brain.focusChannels(ids);
  lastFocus = key;
});

store.on(["selTraces"], () => { updateTraceRows(); requestData(); });

store.on(["hidden3d"], () => {
  brain.setHidden(store.get("hidden3d"));
  renderProbeLegend();
  const s = store.get("session");
  if (s) storage.set(`hidden:${s.dataset}/${s.id}`, store.get("hidden3d"));
});

store.on(["bookmarks"], () => {
  const s = store.get("session");
  timeline.setState({ bookmarks: store.get("bookmarks") });
  if (s) storage.set(`bookmarks:${s.dataset}/${s.id}`, store.get("bookmarks"));
});

store.on(["playing"], () => {
  $("#btn-play").textContent = store.get("playing") ? "\u275A\u275A" : "\u25B6";
  requestData();
});

store.on(["downloads"], () => {
  renderLoading();
  traces.updateNotes(currentNotes());
  renderLegend();
});

function currentNotes() {
  const s = store.get("session");
  if (!s || !loader.traces) return {};
  const missing = new Map((loader.traces.missing || []).flatMap((m) => m.channels.map((c) => [c, m])));
  const out = {};
  for (const { id, lfpId } of traceChannels()) {
    const m = lfpId != null ? missing.get(lfpId) : null;
    if (m) out[`ch-${id}`] = lfpNote(m, probeOfPiece(m.piece));
  }
  return out;
}

store.on(["speed"], () => { $("#speed").value = String(store.get("speed")); });

// dataset picker: one menu, grouped by who recorded the data
const DS_GROUPS = [
  ["Allen Institute", ["visual_coding", "visual_behavior", "functional_connectivity", "openscope"]],
  ["Other labs", ["steinmetz", "ibl"]],
  ["Offline", ["demo"]],
];
store.on(["datasets", "dataset"], () => {
  const sel = $("#dataset-select");
  const all = store.get("datasets"), cur = store.get("dataset");
  const opt = (d) => h("option", { value: d.key, selected: d.key === cur, title: d.available ? d.description : d.reason }, d.available ? d.label : `${d.label} (unavailable)`);
  const used = new Set();
  const groups = DS_GROUPS.map(([name, keys]) => {
    const ds = keys.map((k) => all.find((d) => d.key === k)).filter(Boolean);
    ds.forEach((d) => used.add(d.key));
    return ds.length ? h("optgroup", { label: name }, ...ds.map(opt)) : null;
  }).filter(Boolean);
  const rest = all.filter((d) => !used.has(d.key));
  sel.replaceChildren(...groups, ...(rest.length ? [h("optgroup", { label: "More" }, ...rest.map(opt))] : []));
  sel.value = cur;
  storage.set("dataset", store.get("dataset"));
});
$("#dataset-select").addEventListener("change", (e) => { store.set({ dataset: e.target.value }); sidebar.showTab("sessions"); setSidebar(true); });

function setSessionTitle(meta) {
  const el = $("#session-title");
  if (!meta) { el.replaceChildren(h("span", { class: "st-main" }, "No session open")); el.title = ""; return; }
  const desc = meta.description && meta.description !== meta.label && !/^data and metadata for an ecephys session$/i.test(meta.description) ? meta.description : "";
  el.replaceChildren(h("span", { class: "st-main" }, meta.label), desc ? h("span", { class: "st-sub" }, desc) : "");
  el.title = [meta.label, meta.description].filter(Boolean).join("\n");
}

// Presets menu (save / load a view)
{
  const btn = $("#btn-presets"), menu = $("#presets-menu");
  const close = () => { menu.hidden = true; btn.setAttribute("aria-expanded", "false"); };
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!menu.hidden) { close(); return; }
    const r = btn.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    menu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    menu.hidden = false; btn.setAttribute("aria-expanded", "true");
  });
  document.addEventListener("click", (e) => { if (!menu.contains(e.target) || e.target.closest("#btn-preset-save")) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  $("#preset-file").addEventListener("change", close);
}

const saveSettings = debounce(() => storage.set("settings", store.get("settings")), 400);

// while spike times are still downloading, refresh what is on screen every 2 s
let wasPartial = false;
setInterval(() => {
  if (!store.get("session")) return;
  const partial = !!(loader.traces?.partial || loader.activity?.partial);
  if (partial) requestData();
  // keep the Sessions tab's spike progress current, and refresh it once when done
  if ((partial || wasPartial) && sidebar.selected) sidebar._loadPieces({ quiet: true });
  wasPartial = partial;
}, 2000);

// ------------------------------------------------------------------ playback loop
let last = performance.now();
function loop(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (store.get("playing")) {
    const D = duration();
    let t = store.get("time") + dt * store.get("speed");
    if (t >= D) { t = D; store.set({ playing: false }); }
    store.set({ time: t });
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

// ------------------------------------------------------------------ controls
$("#btn-play").addEventListener("click", () => {
  if (!store.get("session")) return;
  if (!store.get("playing") && store.get("time") >= duration()) store.set({ time: 0 });
  store.set({ playing: !store.get("playing") });
});
$("#btn-prev").addEventListener("click", () => jump(-1));
$("#btn-next").addEventListener("click", () => jump(1));
$("#jump-kind").addEventListener("change", (e) => store.set({ jumpKind: e.target.value }));
$("#speed").addEventListener("change", (e) => store.set({ speed: +e.target.value }));
$("#btn-bookmark").addEventListener("click", () => addBookmark());
$("#btn-preset-save").addEventListener("click", () => savePreset());
$("#preset-file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) loadPreset(f); e.target.value = ""; });
// view buttons: pressing one again (without moving the camera) shows the other side
const VIEW_NAMES = { side: ["Side (right)", "Side (left)"], front: ["Front", "Back"], top: ["Top", "Bottom"] };
for (const b of document.querySelectorAll("[data-cam]")) {
  const kind = b.dataset.cam;
  if (VIEW_NAMES[kind]) b.title = "Press again for the other side";
  b.addEventListener("click", () => {
    const flip = VIEW_NAMES[kind] && brain.atView(kind) ? !brain.view.flip : false;
    brain.setView(kind, true, flip);
    for (const o of document.querySelectorAll("[data-cam]")) o.classList.toggle("active", o === b);
    for (const o of document.querySelectorAll("[data-cam]")) {
      const names = VIEW_NAMES[o.dataset.cam];
      if (names) o.textContent = o === b ? names[flip ? 1 : 0] : names[0].replace(" (right)", "");
    }
  });
}

// quick navigation: jump buttons and a "go to" box (seconds, or m:ss, or h:mm:ss)
for (const b of document.querySelectorAll("[data-step]")) {
  b.addEventListener("click", () => seek(store.get("time") + Number(b.dataset.step), { pause: true }));
}
function parseTime(text) {
  const parts = String(text).trim().replace(",", ".").split(":").map(Number);
  if (!parts.length || parts.some((x) => !Number.isFinite(x))) return null;
  return parts.reduce((acc, x) => acc * 60 + x, 0);
}
$("#goto").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const t = parseTime(e.target.value);
  if (t == null) { toast("Type a time like 125.5 or 2:05"); return; }
  seek(t, { pause: true });
  e.target.value = "";
  e.target.blur();
});

// hide / show the side panel (remembered; hidden by default on small screens)
function setSidebar(show) {
  document.body.classList.toggle("sidebar-hidden", !show);
  $("#btn-sidebar").setAttribute("aria-expanded", String(show));
  storage.set("sidebar", show);
}
setSidebar(storage.get("sidebar", window.innerWidth > 900));
$("#btn-sidebar").addEventListener("click", () => setSidebar(document.body.classList.contains("sidebar-hidden")));

document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, select, textarea")) return;
  const w = store.get("settings").traceWindow;
  if (e.code === "Space") { e.preventDefault(); $("#btn-play").click(); }
  else if (e.key === "b" || e.key === "B") addBookmark();
  else if (e.key === "ArrowRight") seek(store.get("time") + (e.shiftKey ? w : w * 0.1), { pause: true });
  else if (e.key === "ArrowLeft") seek(store.get("time") - (e.shiftKey ? w : w * 0.1), { pause: true });
  else if (e.key === "]") jump(1);
  else if (e.key === "[") jump(-1);
});

// quick switch for the spectrogram rows
{
  const b = $("#btn-spectro");
  const sync = () => b.classList.toggle("active", !!store.get("settings").rows.spectro);
  b.addEventListener("click", () => {
    if (!store.get("settings").rows.spectro) track("spectrogram", "Turned on the spectrogram");
    store.setting("rows", { ...store.get("settings").rows, spectro: !store.get("settings").rows.spectro });
  });
  store.on(["settings"], sync); sync();
}

// ------------------------------------------------------------------ windows (dock)
const stimView = new StimulusView($("#stim-body"));
const behavView = new BehaviourView($("#behav-body"));

// Python (Pyodide) with the open session's data; the code loads when its window first shows
let python = null;
const pyHost = h("div", { class: "py-host" });
function pythonContent() {
  if (!python && !pyHost.dataset.loading) {
    pyHost.dataset.loading = "1";
    pyHost.append(h("div", { class: "muted", style: { padding: "10px" } }, "Loading the Python window…"));
    import("./python-panel.js?v=f7913d66e1").then(({ PythonPanel }) => {
      python = new PythonPanel({
        api,
        context: () => {
          const s = store.get("session");
          return s ? { key: `${s.dataset}/${s.id}`, dataset: s.dataset, id: s.id, time: store.get("time"), window: traceWindow() } : {};
        },
        onViewer: (m) => pythonViewer(m),
      });
      pyHost.replaceChildren(python.el);
      if (pyHost.dataset.start) python.start();
    }).catch((e) => pyHost.replaceChildren(h("div", { class: "notice error" }, `The Python window did not load: ${e.message}`)));
  }
  return pyHost;
}
function pythonViewer(m) {
  const s = store.get("session");
  if (!s) return;
  if (m.op === "goto") seek(m.t, { pause: true });
  else if (m.op === "bookmark") {
    const t = Math.min(duration(), Math.max(0, +m.t));
    store.set({ bookmarks: [...store.get("bookmarks"), { id: Math.random().toString(36).slice(2, 9), t, label: m.label || "" }] });
  } else if (m.op === "select") {
    let sel = { ...DEFAULT_SELECTION };
    if (m.mode === "area") {
      if (!s.meta.channels.areas.includes(m.area)) throw new Error(`No channel in area ${m.area} in this session`);
      sel = { ...sel, mode: "area", area: m.area };
    } else if (m.mode === "probe") {
      const p = s.meta.probes.find((x) => x.name === m.probe || String(x.id) === m.probe);
      if (!p) throw new Error(`No probe named ${m.probe}`);
      sel = { ...sel, mode: "probe", probe: p.id };
    }
    store.set({ sel3d: sel, selTraces: { ...sel } });
  }
}

// the elements are kept here: once a window is closed they are no longer in the page
const PARTS = Object.fromEntries(["view3d", "traces", "timeline-part", "stim-body", "behav-body"].map((id) => [id, $(`#${id}`)]));
const WINDOWS = {
  view3d: { title: "3D view", element: () => PARTS.view3d },
  traces: { title: "Traces", element: () => PARTS.traces },
  timeline: { title: "Timeline", element: () => PARTS["timeline-part"] },
  stimulus: {
    title: "Stimulus", setting: "showStimulus", element: () => PARTS["stim-body"], onShow: () => { stimView.last = null; updateStimulus(); },
    float: (b) => (b.w < 520 ? { x: b.x + 6, y: b.y + 70, width: 150, height: 130 } : { x: b.x + 10, y: b.y + 80, width: 220, height: 190 }),
  },
  behaviour: {
    title: "Behaviour", setting: "showBehaviour", element: () => PARTS["behav-body"], onShow: () => updateBehaviour(),
    float: (b) => (b.w < 520 ? { x: b.x + b.w - 166, y: b.y + 70, width: 160, height: 130 } : { x: b.x + Math.max(10, b.w - 250), y: b.y + 80, width: 240, height: 190 }),
  },
  python: {
    title: "Python", element: pythonContent,
    // under the traces on wide screens, so the traces stay in view; floating otherwise
    place: (grid) => {
      const t = window.innerWidth >= 700 && grid("traces");
      return t ? { position: { referencePanel: t, direction: "below" }, initialHeight: Math.round(t.group.element.clientHeight * 0.55) } : null;
    },
    float: (b) => {
      const W = window.innerWidth;
      if (W < 700) return { x: 0, y: Math.round(b.h * 0.35), width: b.w, height: Math.round(b.h * 0.65) };
      const w = Math.min(620, b.w * 0.6), hh = Math.min(520, b.h * 0.8);
      return { x: b.x + b.w - w - 12, y: b.y + 80, width: w, height: hh };
    },
  },
};
const dock = new Dock($("#dock"), WINDOWS, {
  parking: $("#dock-parts"),
  onOpen: (id) => { syncWindowSettings(); if (id === "python") track("python", "Opened the Python window"); },
  onClose: () => syncWindowSettings(),
});
{
  const st = { ...DEFAULT_SETTINGS, ...(storage.get("settings") || {}) };
  dock.restore(Object.entries(WINDOWS).filter(([, w]) => w.setting && st[w.setting]).map(([id]) => id));
}
// the Stimulus / Behaviour settings follow their windows (and presets can open them)
function syncWindowSettings() {
  for (const [id, w] of Object.entries(WINDOWS)) {
    if (w.setting && !!store.get("settings")[w.setting] !== dock.has(id)) store.setting(w.setting, dock.has(id));
  }
  syncShowButtons();
}
function syncShowButtons() {
  $("#btn-stim").classList.toggle("active", dock.has("stimulus"));
  $("#btn-behav").classList.toggle("active", dock.has("behaviour"));
  $("#btn-python").classList.toggle("active", dock.has("python"));
}
store.on(["settings"], () => {
  const st = store.get("settings");
  for (const [id, w] of Object.entries(WINDOWS)) if (w.setting && !!st[w.setting] !== dock.has(id)) dock.toggle(id, !!st[w.setting]);
});

$("#btn-stim").addEventListener("click", () => {
  if (!dock.has("stimulus")) track("stimulus-screen", "Turned on the stimulus screen");
  dock.toggle("stimulus");
});
$("#btn-behav").addEventListener("click", () => {
  if (!dock.has("behaviour")) track("behaviour-window", "Turned on the behaviour window");
  dock.toggle("behaviour");
});
$("#btn-python").addEventListener("click", () => {
  const on = !dock.has("python");
  if (on) pyHost.dataset.start = "1";
  dock.toggle("python", on);
  if (on) python?.start();
});
syncShowButtons();
const pyOk = supports("pyData");
pyOk.then((ok) => { $("#btn-python").hidden = !ok; if (!ok && dock.has("python")) dock.close("python"); });

// Windows menu: which windows are open, and the standard arrangements
{
  const btn = $("#btn-windows"), menu = $("#windows-menu");
  const close = () => { menu.hidden = true; btn.setAttribute("aria-expanded", "false"); };
  const build = async () => {
    const ok = await pyOk;
    const items = Object.entries(WINDOWS).filter(([id]) => id !== "python" || ok).map(([id, w]) =>
      h("button", { class: "menu-item check", role: "menuitemcheckbox", "aria-checked": String(dock.has(id)),
        onclick: () => {
          if (id === "python" && !dock.has(id)) pyHost.dataset.start = "1";
          dock.toggle(id); if (id === "python") python?.start(); close();
        } },
      h("span", { class: "tick" }, dock.has(id) ? "✓" : ""), w.title));
    menu.replaceChildren(...items, h("div", { class: "menu-sep" }),
      h("button", { class: "menu-item", role: "menuitem", onclick: () => { dock.reset("side"); close(); } }, "Arrange: traces beside the 3D view"),
      h("button", { class: "menu-item", role: "menuitem", onclick: () => { dock.reset("below"); close(); } }, "Arrange: traces below the 3D view"),
      h("div", { class: "menu-note" }, "Drag a window's tab onto another window to put them side by side, above each other or together as tabs. ⧉ floats a window, ⛶ makes it fill the page, splitters resize."));
  };
  btn.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!menu.hidden) { close(); return; }
    await build();
    const r = btn.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    menu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    menu.hidden = false; btn.setAttribute("aria-expanded", "true");
  });
  document.addEventListener("click", (e) => { if (!menu.contains(e.target)) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
}

// ------------------------------------------------------------------ behaviour window
function updateBehaviour() {
  const s = store.get("session"), st = store.get("settings");
  if (!dock.has("behaviour")) return;
  const has = !!s && (s.meta.has_pupil || (loader.traces?.running?.t?.length ?? 0) > 0);
  behavView.setNote(!s ? "Open a session to see the mouse's pupil, running and licks." : has ? "" : "This session has no pupil or running data.");
  if (has) behavView.draw(store.get("time"), loader.traces, s.meta.pupil_range, st.runThreshold, s.meta.running_range);
}
store.on(["time", "session", "settings"], updateBehaviour);

// ------------------------------------------------------------------ stimulus window
let stimFor = null;
function updateStimulus() {
  const s = store.get("session");
  $("#btn-stim").closest(".view-bar").hidden = !s;
  document.body.classList.toggle("no-session", !s); // floating Stimulus / Behaviour hide until a session is open
  if (!dock.has("stimulus")) return;
  if (!s) { stimFor = null; stimView.setStatus("Open a session to see what was on the mouse's screen."); return; }
  const key = `${s.dataset}/${s.id}`;
  if (stimFor !== key) {
    stimFor = key;
    stimView.setStatus("Reading the stimulus details…");
    api.stimulus(s.dataset, s.id).then((d) => {
      if (stimFor !== key) return;
      stimView.setData(d);
      stimView.setTime(store.get("time"));
    }).catch((e) => { if (stimFor === key) stimView.setStatus(`Stimulus details unavailable (${e.message})`); });
    return;
  }
  stimView.setTime(store.get("time"));
}
store.on(["time", "session", "settings"], updateStimulus);

// ------------------------------------------------------------------ start
async function start() {
  const saved = storage.get("settings");
  if (saved) {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), ...saved, rows: { ...DEFAULT_SETTINGS.rows, ...(saved.rows || {}) } };
    store.set({ settings });
  }
  brain.applySettings(store.get("settings"));
  let status;
  try { status = await api.status(); } catch (e) {
    toast(`Cannot reach the brainviz server: ${e.message}`, "error");
    return;
  }
  const savedDs = storage.get("dataset");
  const dataset = status.datasets.some((d) => d.key === savedDs) ? savedDs : "demo";
  store.set({ datasets: status.datasets, dataset, editTarget: "traces", linkSelection: false });
  const lastSession = storage.get("last");
  if (lastSession) {
    try {
      await api.meta(lastSession.dataset, lastSession.id);
      store.set({ dataset: lastSession.dataset });
      await openSession(lastSession.dataset, lastSession.id);
    } catch { /* not cached any more */ }
  }
  updateReadout();
  renderLegend();
}
start();

// handy for debugging from the console
window.brainviz = { store, brain, traces, timeline, loader };

countVisit();
