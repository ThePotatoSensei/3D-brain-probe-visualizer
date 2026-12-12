// Browser backend: the website version, with no server of its own.
//
// - Session lists come from the DANDI archive API.
// - Opening a session reads only its info (probes, channels, units, behaviour,
//   stimuli: a few MB) from the NWB session file and keeps it on this device.
// - What else to keep is the person's choice ("What to download"): spike times
//   (downloaded with several parallel readers into the Origin Private File
//   System) and LFP blocks for chosen probes, times and channels.
// - LFP that is not stored is streamed from the files in 5-second blocks (kept
//   in memory for a while).
// - Demo sessions and brain meshes are static files on the website.
//
// It implements the same calls as the Python server's API (see ../api.js).

import { ApiError } from "../api.js?v=f7913d66e1";
import { LFP_BLOCK_S, LfpBlocks } from "./lfp-blocks.js?v=f7913d66e1";
import { WorkerRPC } from "./rpc.js?v=f7913d66e1";
import { BrowserSession, demoLfp } from "./session.js?v=f7913d66e1";

// ?dandiApi=<url> points at another archive API (used by the local tests)
const DANDI = new URLSearchParams(self.location?.search || "").get("dandiApi") || "https://api.dandiarchive.org/api";
const ROOT = "brainviz";
const BLOCK = 1 << 20;          // spikes per download block (must match spike-worker.js)
const DOWNLOADERS = 4;          // parallel readers for spike times
const VERSION = "0.2.0-web";

const DATASETS = [
  { key: "demo", label: "Demo", description: "Synthetic sessions bundled with the website: try every feature instantly." },
  { key: "visual_coding", label: "Visual Coding", dandiset: "000021",
    description: "Allen Brain Observatory Visual Coding – Neuropixels (DANDI 000021): passive viewing of visual stimuli." },
  { key: "visual_behavior", label: "Visual Behavior", dandiset: "000713",
    description: "Allen Visual Behavior – Neuropixels (DANDI 000713): mice doing an image change detection task." },
  { key: "functional_connectivity", label: "Functional Connectivity", dandiset: "000022",
    description: "Allen Visual Coding – Neuropixels, functional connectivity stimulus set (DANDI 000022): fewer kinds of stimuli, many more repeats." },
  { key: "steinmetz", label: "Steinmetz 2019", dandiset: "000017", minSize: 1e6,
    description: "Steinmetz et al., Nature 2019 (DANDI 000017): ~30,000 neurons in 42 brain regions while mice report which side has the higher contrast by turning a wheel. No LFP in these files." },
  { key: "openscope", label: "OpenScope", dandisets: [
      { id: "001637", name: "Predictive Processing" },
      { id: "001568", name: "Cross-Species V2" },
      { id: "001417", name: "Psycode" },
      { id: "000253", name: "Global/Local Oddball" },
      { id: "000690", name: "Vision2Hippocampus" },
    ],
    description: "Allen Institute OpenScope projects recorded with Neuropixels (DANDI 001637 Predictive Processing, 001568 Cross-Species V2, 001417 Psycode, 000253 Global/Local Oddball, 000690 Vision2Hippocampus): experiments designed by other labs, run on the Allen pipeline." },
  { key: "ibl", label: "IBL Brain-Wide Map", dandiset: "000409", minSize: 1e6, include: /desc-processed/,
    description: "International Brain Laboratory Brain-Wide Map (DANDI 000409): Neuropixels recordings across almost the whole mouse brain, placed in the Allen atlas, while mice report on which side a grating appeared by turning a wheel; then passive replay. Only the processed files are used (spikes, wheel, pupil, licks, task). LFP is only in the very large raw files and is not loaded." },
];

// every DANDI dataset behind one entry: [{id, name}]
const dandisetsOf = (cfg) => cfg.dandisets || (cfg.dandiset ? [{ id: cfg.dandiset, name: "" }] : []);

// sessions of a dataset, from one or several DANDI datasets
async function datasetSessions(cfg) {
  const out = [];
  for (const d of dandisetsOf(cfg)) {
    let assets;
    try { assets = await listAssets(d.id); } catch (e) { if (dandisetsOf(cfg).length === 1) throw e; continue; }
    const use = cfg.include ? assets.filter((a) => cfg.include.test(a[1])) : assets;
    for (const s of sessionsFromAssets(use, cfg.minSize)) out.push({ ...s, project: d.name, dandiset: d.id });
  }
  return out;
}

const base = new URL("../../", import.meta.url); // the site's web root
// keeps this build's ?v= stamp, so a new build never runs with cached old workers
const workerUrl = (name) => new URL(`./${name}${new URL(import.meta.url).search}`, import.meta.url);

// ------------------------------------------------------------------ storage
const store = new WorkerRPC(workerUrl("spike-worker.js"));
const dirOf = (ds, sid) => `${ROOT}/${ds}/${sid}`;

function localGet(k, fallback) { try { const v = localStorage.getItem(`brainviz:${k}`); return v ? JSON.parse(v) : fallback; } catch { return fallback; } }
function localSet(k, v) { try { localStorage.setItem(`brainviz:${k}`, JSON.stringify(v)); } catch { /* full or blocked */ } }

const memoryRecords = new Map(); // used when on-device storage is unavailable
async function saveRecord(rec) {
  memoryRecords.set(`${rec.dataset}/${rec.id}`, rec);
  try { await store.call("putText", { dir: dirOf(rec.dataset, rec.id), name: "session.json", text: JSON.stringify(rec) }); } catch { /* memory only */ }
  const reg = localGet("sessions", {});
  const ch = rec.info.channels;
  reg[`${rec.dataset}/${rec.id}`] = {
    label: rec.label,
    session_bytes: rec.size || null,
    lfp_bytes: (rec.probes || []).reduce((t, p) => t + (p.size || 0), 0) || null,
    n_lfp: (rec.probes || []).filter((p) => p.url).length,
    areas: [...new Set(ch.areas.filter((a) => a && a !== "None"))].sort(),
    n_units: rec.info.units?.ids.length || 0,
    n_probes: new Set(ch.probe_ids).size,
  };
  localSet("sessions", reg);
}

// bump when the session-file reader learns something new: sessions read by an
// older version are read again (only the small session part, not the spikes)
const READER_VERSION = 3;

async function loadRecord(ds, sid) {
  const key = `${ds}/${sid}`;
  if (memoryRecords.has(key)) return memoryRecords.get(key);
  let text = null;
  try { text = await store.call("getText", { dir: dirOf(ds, sid), name: "session.json" }); } catch { /* none */ }
  if (!text) return null;
  const rec = JSON.parse(text);
  if (ds !== "demo" && rec.reader !== READER_VERSION) return null;
  if (rec.path && ds !== "demo") { // records saved by older versions had long labels
    const project = (String(rec.label || "").match(/^([^·]+?) · Mouse /) || [])[1] || "";
    const sub = rec.path.split("/")[0].replace(/^sub-/, "");
    rec.description = rec.description ?? rec.info?.description ?? "";
    rec.label = sessionLabel({ path: rec.path, project }, sub);
  }
  memoryRecords.set(key, rec);
  return rec;
}

async function storedSessions() {
  let list = [];
  try { list = await store.call("listAll", { root: ROOT }); } catch { /* no storage */ }
  const out = new Map();
  for (const e of list) {
    const parts = e.path.split("/");
    if (parts.length < 3) continue;
    const [, ds, sid] = parts;
    out.set(`${ds}/${sid}`, { ds, sid, files: e.files });
  }
  for (const k of memoryRecords.keys()) if (!out.has(k)) { const [ds, sid] = k.split("/"); out.set(k, { ds, sid, files: { "session.json": 0 } }); }
  return out;
}

// ------------------------------------------------------------------ DANDI
async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new ApiError(r.status, `${r.status} ${r.statusText} from DANDI`);
  return r.json();
}

async function listAssets(dandiset) {
  const cacheKey = `assets:${dandiset}`;
  const cached = localGet(cacheKey, null);
  if (cached && Date.now() - cached.at < 7 * 864e5) return cached.assets;
  const assets = [];
  let url = `${DANDI}/dandisets/${dandiset}/versions/draft/assets/?page_size=400`;
  while (url) {
    const r = await getJSON(url);
    for (const a of r.results) assets.push([a.asset_id, a.path, a.size]);
    url = r.next;
  }
  localSet(cacheKey, { at: Date.now(), assets });
  return assets;
}

// short name of a session from its file name: a date (2017-11-01), the start of an
// IBL id (6713a4a7) or an Allen session number
function sessionTag(path) {
  const m = path.split("/").pop().match(/ses-([^_.]+)/);
  if (!m) return "";
  const v = m[1];
  const d = v.match(/(?:^|\D)((?:19|20)\d{2})(\d{2})(\d{2})T/) || v.match(/(?:^|\D)((?:19|20)\d{2})-(\d{2})-(\d{2})/);
  if (d) return `${d[1]}-${d[2]}-${d[3]}`;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(v)) return v.slice(0, 8);
  return v.slice(0, 20);
}
const sessionLabel = (s, sub) => {
  const tag = sessionTag(s.path);
  return `${s.project ? `${s.project} · ` : ""}Mouse ${sub}${tag ? ` · ${tag}` : ""}`;
};

const isProbeFile = (path) => /_probe-\d+/.test(path) || /lfp/i.test(path.split("/").pop());

function sessionsFromAssets(assets, minSize = 150e6) {
  const folders = new Map();
  for (const [id, path, size] of assets) {
    if (!path.endsWith(".nwb")) continue;
    const folder = path.includes("/") ? path.split("/")[0] : "";
    if (!folders.has(folder)) folders.set(folder, []);
    folders.get(folder).push({ id, path, size });
  }
  const sessions = [];
  for (const [folder, files] of folders) {
    const probes = files.filter((f) => isProbeFile(f.path));
    const main = files.filter((f) => !isProbeFile(f.path) && !/_image\.nwb$/.test(f.path) && !/ophys/i.test(f.path) && f.size > minSize);
    for (const f of main) {
      sessions.push({
        id: f.id, folder, path: f.path, size: f.size,
        probeFiles: probes.map((p) => ({ id: p.id, path: p.path, size: p.size })),
        nSessionsInFolder: main.length,
      });
    }
  }
  return sessions;
}

async function s3Url(assetId) {
  const cacheKey = "urls";
  const cache = localGet(cacheKey, {});
  if (cache[assetId]) return cache[assetId];
  const meta = await getJSON(`${DANDI}/assets/${assetId}/`);
  const url = (meta.contentUrl || []).find((u) => u.includes("amazonaws.com")) || `${DANDI}/assets/${assetId}/download/`;
  cache[assetId] = url;
  localSet(cacheKey, cache);
  return url;
}

// ------------------------------------------------------------------ jobs
const jobs = new Map();
let jobCounter = 0;
function startJob(meta, fn) {
  const id = `j${++jobCounter}`;
  const job = { id, status: "running", bytes: 0, step: "", error: null, ...meta };
  jobs.set(id, job);
  const progress = (p) => Object.assign(job, p);
  fn(progress).then(() => { job.status = "done"; }).catch((e) => { job.status = "error"; job.error = e.message; });
  return id;
}

// ------------------------------------------------------------------ the open session
let current = null; // {key, record, session, spikes: SpikeStore, downloader, lfpWorkers}

class SpikeStore {
  constructor(dir, units) {
    this.dir = dir;
    this.total = units ? units.spike_total : 0;
    this.index = units ? units.spike_index : [];
    this.state = null;
  }
  async init() {
    if (!this.total) { this.state = { nBlocks: 0, done: 0, persistent: false }; return this.state; }
    this.state = await store.call("init", { dir: this.dir, total: this.total, index: this.index });
    return this.state;
  }
  async progress() {
    if (!this.total) return { fraction: 1, complete: true, total: 0 };
    const s = await store.call("status");
    const fraction = s ? s.done / s.nBlocks : 0;
    return { fraction, complete: s && s.done === s.nBlocks, total: this.total, persistent: this.state?.persistent, wanted: this.wanted !== false };
  }
  async bin(units, t0, dt, nBins) {
    if (!this.total) return new Float32Array(units.length * nBins).fill(NaN);
    return store.call("bin", { units, t0, dt, nBins });
  }
  async times(units, t0, t1) {
    if (!this.total) return { offsets: new Uint32Array(units.length + 1), times: new Float32Array(0), ready: new Uint8Array(units.length).fill(1) };
    return store.call("times", { units, t0, t1 });
  }
  async overview(units, duration, nBins) { return store.call("overview", { units, duration, nBins }); }
}

// Downloads spike times in 1M-spike blocks with several NWB readers in parallel.
class SpikeDownloader {
  constructor(url, total) {
    this.url = url; this.total = total;
    this.stopped = false; this.workers = [];
  }
  async run() {
    const status = await store.call("status");
    const todo = status.doneMap.map((d, i) => (d ? -1 : i)).filter((i) => i >= 0);
    if (!todo.length) return;
    let next = 0;
    const n = Math.min(DOWNLOADERS, todo.length);
    for (let w = 0; w < n; w++) this.workers.push(new WorkerRPC(workerUrl("nwb-worker.js")));
    await Promise.all(this.workers.map(async (wk) => {
      await wk.call("open", { key: "s", url: this.url });
      while (!this.stopped && next < todo.length) {
        const block = todo[next++];
        const start = block * BLOCK, stop = Math.min(this.total, start + BLOCK);
        const f64 = await wk.call("spikes", { key: "s", start, stop });
        if (this.stopped) break;
        const f32 = Float32Array.from(f64);
        await store.call("write", { block, data: f32 }, [f32.buffer]);
      }
    }));
    await store.call("flush");
    this.workers.forEach((w) => w.terminate());
    this.workers = [];
  }
  stop() { this.stopped = true; this.workers.forEach((w) => w.terminate()); this.workers = []; }
}

const opening = new Map();
function openSession(ds, sid) {
  const key = `${ds}/${sid}`;
  if (current?.key === key) return Promise.resolve(current);
  if (!opening.has(key)) opening.set(key, doOpen(ds, sid).finally(() => opening.delete(key)));
  return opening.get(key);
}

// what the user chose to download for a session: {spikes: true|false}; null = not asked yet
const planKey = (key) => `plan:${key}`;
function getPlan(key) { return localGet(planKey(key), null); }
function setPlan(key, patch) { const p = { ...(getPlan(key) || {}), ...patch, at: Date.now() }; localSet(planKey(key), p); return p; }

function startDownloader() {
  const c = current;
  if (!c || c.record.demoSpikes || !c.record.info.units?.spike_total) return;
  c.spikes.progress().then((p) => {
    if (p.complete || current !== c) return;
    const dl = new SpikeDownloader(c.record.sessionUrl, c.record.info.units.spike_total);
    c.downloader = dl;
    dl.run().catch((e) => { dl.error = e.message; console.warn("spike download stopped:", e.message); });
  });
}

async function doOpen(ds, sid) {
  const key = `${ds}/${sid}`;
  const record = await loadRecord(ds, sid);
  if (!record) throw new ApiError(409, "Download the session first", "session");
  // close the previous one
  if (current) { current.downloader?.stop(); current.lfpWorkers.forEach((w) => w.terminate()); }
  const spikes = new SpikeStore(dirOf(ds, sid), record.info.units);
  await spikes.init();
  const lfpWorkers = new Map();
  const lfpIds = new Map();
  const probeOf = (pid) => record.probes.find((p) => Number(p.id) === Number(pid));
  // one reader per probe file for viewing
  const viewWorker = (pid) => {
    let w = lfpWorkers.get(Number(pid));
    if (!w) {
      w = new WorkerRPC(workerUrl("nwb-worker.js"));
      lfpWorkers.set(Number(pid), w);
      w.ready = w.call("open", { key: "lfp", url: probeOf(pid).url, series: probeOf(pid).series || null });
    }
    return w;
  };
  const stream = async (pid, t0, t1) => {
    const w = viewWorker(pid);
    await w.ready;
    return w.call("lfp", { key: "lfp", t0, t1 });
  };
  const blocks = new LfpBlocks({ dir: dirOf(ds, sid), store, stream });
  await blocks.init();
  const services = {
    spikes,
    knownLfpIds: (pid) => lfpIds.get(pid) || null,
    // first and last time in a probe's LFP file (null for the demo)
    lfpSpan: async (pid) => {
      const probe = probeOf(pid);
      if (!probe || probe.demo || !probe.url) return null;
      const w = viewWorker(pid);
      await w.ready;
      return (await w.call("lfpInfo", { key: "lfp" })).span || null;
    },
    lfp: async (pid, t0, t1) => {
      const probe = probeOf(pid);
      if (!probe) throw new Error("no LFP file");
      if (probe.demo) {
        const r = demoLfp(record.info.demo, probe.index, t0, t1);
        const ids = record.info.channels.ids.filter((_, i) => record.info.channels.probe_ids[i] === Number(pid));
        lfpIds.set(Number(pid), ids);
        return { ...r, ids };
      }
      const r = await blocks.read(Number(pid), t0, t1);
      lfpIds.set(Number(pid), Array.from(r.ids));
      return r;
    },
  };
  const session = new BrowserSession(record, services);
  // what each probe's LFP file holds (channels, samples): read once, all probes at the same time
  const lfpMeta = new Map(), lfpMetaDone = new Map();
  const probeLfp = (pid) => {
    pid = Number(pid);
    if (!lfpMeta.has(pid)) {
      const work = (async () => {
        const w = viewWorker(pid);
        await w.ready;
        return w.call("lfpInfo", { key: "lfp" });
      })();
      const limit = new Promise((_, no) => setTimeout(() => no(new Error("the file took too long to answer")), 60000));
      lfpMeta.set(pid, Promise.race([work, limit])
        .catch((e) => ({ error: e.message }))
        .then((info) => { if (!info.error) lfpMetaDone.set(pid, info); return info; }));
    }
    return lfpMeta.get(pid);
  };
  current = { key, record, session, spikes, lfpWorkers, blocks, viewWorker, probeLfp, lfpMetaDone, downloader: null };
  // spike times download only when chosen (or when a download had already started before this choice existed)
  const plan = ds === "demo" ? { spikes: true } : getPlan(key);
  let wanted = plan?.spikes;
  if (wanted == null) {
    const pr = await spikes.progress();
    wanted = !!(pr.complete || pr.fraction > 0);
    if (wanted) setPlan(key, { spikes: true });
  }
  spikes.wanted = !!wanted;
  if (wanted) startDownloader();
  return current;
}

// ------------------------------------------------------------------ demo
async function demoIndex() {
  const r = await fetch(new URL("demo/index.json", base));
  if (!r.ok) throw new ApiError(r.status, "Demo data is missing from this website build");
  return r.json();
}

async function downloadDemo(sid, progress) {
  progress({ step: "session" });
  const info = await (await fetch(new URL(`demo/${sid}/session.json`, base))).json();
  const idx = await demoIndex();
  const entry = idx.find((s) => s.id === sid);
  const probes = [...new Set(info.channels.probe_ids)].map((id, i) => ({ id, name: info.demo.probe_names[i], demo: true, index: i }));
  const record = { dataset: "demo", id: sid, label: entry?.label || `Demo ${sid}`, info, probes, demoSpikes: true };
  await saveRecord(record);
  // spikes: one small file, written into the same on-device store as real sessions
  progress({ step: "spikes" });
  const buf = await (await fetch(new URL(`demo/${sid}/spikes.f32`, base))).arrayBuffer();
  const all = new Float32Array(buf);
  progress({ bytes: buf.byteLength });
  // the spike store holds one session at a time: pause the open one, write, then reattach it
  current?.downloader?.stop();
  const tmp = new SpikeStore(dirOf("demo", sid), info.units);
  await tmp.init();
  for (let b = 0; b * BLOCK < all.length; b++) {
    const part = all.slice(b * BLOCK, Math.min(all.length, (b + 1) * BLOCK));
    await store.call("write", { block: b, data: part }, [part.buffer]);
  }
  await store.call("flush");
  if (current) {
    if (current.key === `demo/${sid}`) current = null;
    else { await current.spikes.init(); if (current.spikes.wanted) startDownloader(); }
  }
}

// ------------------------------------------------------------------ DANDI session download
async function downloadDandi(ds, sid, progress) {
  const cfg = DATASETS.find((d) => d.key === ds);
  const sessions = await datasetSessions(cfg);
  const s = sessions.find((x) => x.id === sid);
  if (!s) throw new Error("Session not found on DANDI");
  progress({ step: "finding the file" });
  const url = await s3Url(s.id);
  progress({ step: "reading session info" });
  const w = new WorkerRPC(workerUrl("nwb-worker.js"));
  try {
    await w.call("open", { key: "s", url });
    const info = await w.call("session", { key: "s" });
    const infoBytes = await w.call("bytes");
    progress({ bytes: infoBytes });
    const probeIds = new Set(info.channels.probe_ids.map(Number));
    const probes = [];
    for (const f of s.probeFiles) {
      const m = f.path.match(/_probe-(\d+)/);
      if (m && probeIds.has(Number(m[1]))) probes.push({ id: Number(m[1]), assetId: f.id, size: f.size });
    }
    progress({ step: "finding the LFP files" });
    for (const p of probes) p.url = await s3Url(p.assetId);
    if (!probes.length) {
      // newer files keep the LFP inside the session file
      for (const series of info.lfp_series || []) {
        for (const pid of series.probes) if (!probes.some((q) => q.id === Number(pid))) probes.push({ id: Number(pid), url, series: series.path, size: 0, inSession: true });
      }
    }
    const names = new Map();
    info.channels.probe_ids.forEach((pid, i) => { if (info.channels.group_names[i]) names.set(Number(pid), info.channels.group_names[i]); });
    for (const p of probes) p.name = names.get(p.id) || `probe ${p.id}`;
    const sub = s.folder.replace(/^sub-/, "");
    const record = {
      dataset: ds, id: sid,
      label: sessionLabel(s, sub), description: info.description || "", reader: READER_VERSION, infoBytes,
      info, probes, sessionUrl: url, path: s.path, size: s.size,
    };
    // typed arrays -> plain arrays for JSON
    record.info = JSON.parse(JSON.stringify(info, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v)));
    await saveRecord(record);
  } finally {
    w.terminate();
  }
}

// Demo sessions have no stimulus file: give their tables plausible parameters
function demoStimulus(tables) {
  return {
    templates: {},
    tables: tables.map((tb) => {
      const n = tb.starts.length, name = tb.table.toLowerCase();
      const cols = { stimulus_name: tb.names || new Array(n).fill(tb.table) };
      if (/grating/.test(name)) {
        cols.orientation = Array.from({ length: n }, (_, i) => (i * 45) % 180 + (name.includes("drift") ? (i % 8 >= 4 ? 180 : 0) : 0));
        cols.spatial_frequency = Array.from({ length: n }, (_, i) => [0.02, 0.04, 0.08, 0.16][i % 4]);
        cols.temporal_frequency = new Array(n).fill(name.includes("drift") ? 2 : 0);
        cols.phase = Array.from({ length: n }, (_, i) => (i % 4) / 4);
        cols.contrast = new Array(n).fill(0.8);
      } else if (/gabor/.test(name)) {
        cols.orientation = Array.from({ length: n }, (_, i) => (i * 45) % 180);
        cols.x_position = Array.from({ length: n }, (_, i) => -30 + (i % 9) * 7.5);
        cols.y_position = Array.from({ length: n }, (_, i) => -30 + ((i / 9) | 0) % 9 * 7.5);
        cols.spatial_frequency = new Array(n).fill(0.08); cols.temporal_frequency = new Array(n).fill(4); cols.size = new Array(n).fill(20);
      } else if (/flash/.test(name)) {
        cols.color = Array.from({ length: n }, (_, i) => (i % 2 ? 1 : -1));
      }
      return { table: tb.table, starts: tb.starts, stops: tb.stops, cols };
    }),
  };
}

// ------------------------------------------------------------------ meshes
const meshCache = new Map();
const meshIndex = new Map();
function loadMesh(folder, entry) {
  const key = `${folder}/${entry.file}`;
  // the promise is kept, so a mesh asked for twice at the same time is fetched once
  if (!meshCache.has(key)) {
    meshCache.set(key, (async () => {
      const r = await fetch(new URL(`${folder}/${entry.file}`, base));
      if (!r.ok) throw new Error(`mesh ${entry.acronym} missing`);
      const buf = await r.arrayBuffer();
      const head = new Uint32Array(buf, 0, 2);
      const nv = head[0], nf = head[1];
      return {
        acronym: entry.acronym, name: entry.name, color: entry.color,
        vertices: new Float32Array(buf, 8, nv * 3),
        faces: new Uint32Array(buf, 8 + nv * 12, nf * 3),
      };
    })().catch((e) => { meshCache.delete(key); throw e; }));
  }
  return meshCache.get(key);
}

// for the console and tests
export async function debugState() {
  return {
    key: current?.key, hasDownloader: !!current?.downloader, stopped: current?.downloader?.stopped,
    workers: current?.downloader?.workers.length, error: current?.downloader?.error,
    status: await store.call("status").catch((e) => e.message),
    lfpMemoryMB: current?.blocks ? Math.round(current.blocks.memBytes / 1e6) : null,
    lfpStored: current?.blocks ? Object.fromEntries([...current.blocks.stored.keys()].map((pid) => [pid, current.blocks.storedFor(pid)])) : null,
  };
}

function fmtMin(sec) { return sec >= 90 ? `${(sec / 60).toFixed(sec >= 600 ? 0 : 1)} min` : `${Math.round(sec)} s`; }

// size of the whole recording on DANDI (session file and any LFP files)
function sizeText(s, known) {
  const gb = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
  const lfp = known?.lfp_bytes ?? s.probeFiles.reduce((t, f) => t + f.size, 0) / Math.max(1, s.nSessionsInFolder);
  // what is on DANDI; only what you choose gets downloaded
  return `${gb(s.size + lfp)} on DANDI · you choose what to download`;
}

// ------------------------------------------------------------------ API
export const browserApi = {
  kind: "browser",

  async status() {
    const est = await store.call("estimate").catch(() => null);
    return {
      version: VERSION,
      cache_dir: "this browser's storage",
      storage: est,
      datasets: DATASETS.map((d) => ({ key: d.key, label: d.label, description: d.description, available: true })),
    };
  },

  async sessions(ds) {
    const stored = await storedSessions();
    const reg = localGet("sessions", {});
    if (ds === "demo") {
      const idx = await demoIndex();
      return { sessions: idx.map((s) => ({ ...s, cached: stored.has(`demo/${s.id}`) })) };
    }
    const cfg = DATASETS.find((d) => d.key === ds);
    if (!cfg) throw new ApiError(404, `Unknown dataset ${ds}`);
    const list = await datasetSessions(cfg);
    return {
      sessions: list.map((s) => {
        const known = reg[`${ds}/${s.id}`];
        const sub = s.folder.replace(/^sub-/, "");
        return {
          id: s.id,
          label: sessionLabel(s, sub),
          session_type: "",
          genotype: sizeText(s, known),
          areas: known?.areas || [],
          n_probes: known?.n_probes ?? (s.probeFiles.length ? Math.round(s.probeFiles.length / s.nSessionsInFolder) : "?"),
          n_units: known?.n_units ?? "?",
          cached: stored.has(`${ds}/${s.id}`),
        };
      }),
    };
  },

  async pieces(ds, sid) {
    const key = `${ds}/${sid}`;
    // only this session's folder (listing every stored session is slow once a lot of LFP is kept)
    const files = await store.call("listFiles", { dir: dirOf(ds, sid) }).catch(() => ({}));
    const rec = Object.keys(files).length || memoryRecords.has(key) ? await loadRecord(ds, sid) : null;
    const out = [{ key: "session", label: "Session info and behaviour (a few MB)", kind: "session", est_bytes: null, cached: !!rec }];
    if (rec) {
      // how much is stored: the open session knows; otherwise read the small per-block flags file
      let fraction = 0;
      if (current?.key === key) fraction = (await current.spikes.progress()).fraction;
      else if (files["spikes.done"]) {
        const flags = new Uint8Array((await store.call("getBin", { dir: dirOf(ds, sid), name: "spikes.done" }).catch(() => null)) || new ArrayBuffer(0));
        fraction = flags.length ? flags.reduce((t, x) => t + (x ? 1 : 0), 0) / flags.length : 0;
      }
      const wanted = current?.key === key ? current.spikes.wanted !== false : getPlan(key)?.spikes === true || ds === "demo";
      const complete = fraction >= 1 || !rec.info.units?.spike_total;
      out.push({
        key: "spikes", label: "Spike times", kind: "spikes",
        est_bytes: rec.info.units ? rec.info.units.spike_total * 4 : 0,
        note: complete ? "stored on this device"
          : !wanted ? `not downloaded${fraction ? ` (${Math.round(fraction * 100)}% here)` : ""} · choose in “What to download”`
            : `${Math.round(fraction * 100)}% downloaded`,
        cached: complete,
      });
      for (const p of rec.probes) {
        let n = 0, bytes = 0;
        for (const [name, size] of Object.entries(files)) if (name.startsWith(`lfp_${p.id}_b`)) { n++; bytes += size; }
        const note = n ? `streamed while you watch · ${fmtMin(n * LFP_BLOCK_S)} on this device (${(bytes / 1e6).toFixed(0)} MB)` : "streamed while you watch";
        out.push({ key: `lfp_${p.id}`, label: `LFP · ${p.name}`, kind: "lfp", probe_id: p.id, est_bytes: null, note, cached: true });
      }
    }
    return { pieces: out };
  },

  async download(ds, sid, pieces) {
    const want = pieces.filter((k) => k === "session");
    // a saved record only counts if the current reader can use it (else read the file again)
    if (!want.length || (await loadRecord(ds, sid))) return { job_id: null, cached: true };
    const id = startJob({ dataset: ds, session_id: sid, pieces: want }, (progress) =>
      (ds === "demo" ? downloadDemo(sid, progress) : downloadDandi(ds, sid, progress)));
    return { job_id: id, cached: false };
  },

  async job(id) {
    const j = jobs.get(id);
    if (!j) throw new ApiError(404, "Unknown job");
    const { stop, ...rest } = j;
    return rest;
  },

  async cache() {
    const stored = await storedSessions();
    const reg = localGet("sessions", {});
    const entries = [];
    for (const [key, e] of stored) {
      const label = reg[key]?.label || key;
      const meta = (e.files["session.json"] || 0);
      entries.push({ key: `${key}/session`, dataset: e.ds, session_id: e.sid, piece: "session", label: `${label} · session info`, bytes: meta, present: true });
      if (e.files["spikes.f32"]) {
        entries.push({ key: `${key}/spikes`, dataset: e.ds, session_id: e.sid, piece: "spikes", label: `${label} · spike times`, bytes: e.files["spikes.f32"] + (e.files["spikes.done"] || 0), present: true });
      }
      // downloaded LFP, per probe
      const lfp = new Map();
      for (const [name, size] of Object.entries(e.files)) {
        const m = /^lfp_(-?\d+)_b\d+\.bin$/.exec(name);
        if (!m) continue;
        const x = lfp.get(m[1]) || { n: 0, bytes: 0 };
        x.n++; x.bytes += size; lfp.set(m[1], x);
      }
      if (lfp.size) {
        const rec = await loadRecord(e.ds, e.sid).catch(() => null);
        for (const [pid, x] of lfp) {
          const name = rec?.probes?.find((p) => String(p.id) === pid)?.name || `probe ${pid}`;
          entries.push({ key: `${key}/lfp_${pid}`, dataset: e.ds, session_id: e.sid, piece: `lfp_${pid}`, label: `${label} · LFP ${name} (${fmtMin(x.n * LFP_BLOCK_S)})`, bytes: x.bytes, present: true });
        }
      }
    }
    const est = await store.call("estimate").catch(() => null);
    return {
      cache_dir: est ? `this browser · ${(est.usage / 1e6).toFixed(0)} MB used of ${(est.quota / 1e9).toFixed(0)} GB allowed` : "this browser's storage",
      entries,
      total_bytes: entries.reduce((s, e) => s + e.bytes, 0),
    };
  },

  async deleteCache(keys) {
    const removed = [];
    for (const k of keys) {
      const [ds, sid, piece] = k.split("/");
      const sessionKey = `${ds}/${sid}`;
      if (piece && piece.startsWith("lfp_")) {
        // downloaded LFP of one probe: remove just those blocks
        const pid = Number(piece.slice(4));
        await store.call("removeFiles", { dir: dirOf(ds, sid), prefix: `lfp_${pid}_b` }).catch(() => null);
        if (current?.key === sessionKey) current.blocks.forget(pid);
        removed.push(k);
        continue;
      }
      if (current?.key === sessionKey) { current.downloader?.stop(); current.lfpWorkers.forEach((w) => w.terminate()); current = null; }
      // spikes alone or the whole session: in the browser both live in one folder, so remove the folder
      await store.call("remove", { dir: dirOf(ds, sid) }).catch(() => null);
      memoryRecords.delete(sessionKey);
      const reg = localGet("sessions", {});
      delete reg[sessionKey];
      localSet("sessions", reg);
      removed.push(k);
    }
    return { removed };
  },

  // what this session is made of on DANDI and what is on this device, for "What to download".
  // Answers at once from what is known; {measure: true} also opens the probes' LFP files
  // (all at the same time) for their exact length and channel count.
  async sessionSizes(ds, sid, { measure = false } = {}) {
    const cur = await openSession(ds, sid);
    const rec = cur.record;
    const sessionFile = rec.size || 0;
    const withLfp = (rec.probes || []).filter((p) => p.url);
    const sepFiles = withLfp.filter((p) => p.url !== rec.sessionUrl);
    const probeFiles = sepFiles.reduce((t, p) => t + (p.size || 0), 0);
    const spikeTotal = rec.info.units?.spike_total || 0;
    const prog = await cur.spikes.progress();
    if (measure) await Promise.all(withLfp.map((p) => cur.probeLfp(p.id)));
    const lfp = withLfp.map((p) => {
      const pid = Number(p.id), info = cur.lfpMetaDone.get(pid) || null;
      const n = info?.n || 0, nch = info?.nch || 0, fs = info?.fs || 1250;
      const separate = p.url !== rec.sessionUrl && p.size;
      return { id: pid, name: p.name, seconds: info ? n / fs : cur.session.duration, nch: info ? nch : null, fs,
        bytes: separate ? p.size : info ? n * nch * 2 : null, measured: !!info,
        stored: cur.blocks.storedFor(pid), error: null };
    });
    return {
      total: sessionFile + probeFiles, sessionFile, probeFiles, infoBytes: rec.infoBytes || null,
      spikes: { count: spikeTotal, bytes: spikeTotal * 8, fraction: prog.fraction, complete: prog.complete, wanted: prog.wanted, persistent: prog.persistent },
      lfp, plan: getPlan(cur.key), duration: cur.session.duration,
    };
  },

  async setSpikes(ds, sid, on) {
    const cur = await openSession(ds, sid);
    setPlan(cur.key, { spikes: !!on });
    cur.spikes.wanted = !!on;
    if (on) { if (!cur.downloader || cur.downloader.stopped) startDownloader(); } else { cur.downloader?.stop(); cur.downloader = null; }
    return { ok: true };
  },

  async planOf(ds, sid) { return getPlan(`${ds}/${sid}`); },

  async markPlanSeen(ds, sid) { setPlan(`${ds}/${sid}`, { seen: true }); return { ok: true }; },

  // what can be downloaded for offline LFP: per probe, channels and what is stored already
  async lfpPlan(ds, sid) {
    const cur = await openSession(ds, sid);
    const probes = [];
    const withLfp = cur.record.probes.filter((p) => p.url);
    const infos = await Promise.all(withLfp.map((p) => cur.probeLfp(p.id)));
    for (const [k, p] of withLfp.entries()) {
      const info = infos[k];
      probes.push({ id: Number(p.id), name: p.name, nch: info?.nch ?? null, ids: info?.ids ?? [], fs: info?.fs ?? 1250,
        error: info?.error || null, stored: cur.blocks.storedFor(Number(p.id)),
        stored_ks: [...(cur.blocks.stored.get(Number(p.id))?.keys() || [])] });
    }
    return { block_s: LFP_BLOCK_S, probes, speed: cur.lfpSpeed || null };
  },

  // How fast LFP comes from the archive on this connection: read 30 s of one
  // probe with a fresh reader and time it. -> seconds of LFP per second of waiting
  async measureLfp(ds, sid, pid) {
    const cur = await openSession(ds, sid);
    const probe = cur.record.probes.find((p) => Number(p.id) === Number(pid) && p.url);
    if (!probe) throw new ApiError(404, "No LFP file for that probe");
    const w = new WorkerRPC(workerUrl("nwb-worker.js"));
    try {
      await w.call("open", { key: "m", url: probe.url, series: probe.series || null });
      const info = await w.call("lfpInfo", { key: "m" });
      const dur = info.n / (info.fs || 1250);
      const t0 = Math.random() * Math.max(1, dur - 40);
      await w.call("lfp", { key: "m", t0, t1: t0 + 1 }); // warm up: file index
      const a = performance.now();
      await w.call("lfp", { key: "m", t0: t0 + 5, t1: t0 + 35 });
      const secs = (performance.now() - a) / 1000;
      cur.lfpSpeed = { lfpPerSecond: 30 / Math.max(0.05, secs), measuredAt: Date.now(), probe: probe.name };
      return cur.lfpSpeed;
    } finally { w.terminate(); }
  },

  // ranges: [[t0, t1], ...] seconds; channels: {probeId: [ids] | null (all)}
  async downloadLfp(ds, sid, { ranges, channels }) {
    const cur = await openSession(ds, sid);
    const ks = new Set();
    for (const [a, b] of ranges) for (let k = Math.floor(a / LFP_BLOCK_S); k * LFP_BLOCK_S < b; k++) if (k >= 0) ks.add(k);
    const list = [...ks].sort((a, b) => a - b);
    const pids = Object.keys(channels).map(Number);
    const plan = await browserApi.lfpPlan(ds, sid);
    const job = { stopped: false };
    const id = startJob({ dataset: ds, session_id: sid, pieces: pids.map((p) => `lfp_${p}`), kind: "lfp", total: list.length * pids.length, done: 0, skipped: 0 },
      async (progress) => {
        let done = 0, skipped = 0, bytes = 0, failed = 0;
        const began = performance.now();
        let fetched = 0;
        // Four readers side by side, each its own worker (so watching the session is not
        // held up). The work is cut into 1-minute pieces, probe by probe, so even one
        // probe is read by all four. A reader that fails or hangs is replaced and the
        // piece tried again (4 times); pieces that still fail are left for a later try.
        const SLOTS = 4, PIECE = 12; // 12 blocks of 5 s
        const tasks = [];
        for (const pid of pids) for (let i = 0; i < list.length; i += PIECE) tasks.push({ pid, ks: list.slice(i, i + PIECE) });
        const slots = Array.from({ length: SLOTS }, () => ({ pid: null, w: null }));
        const readerFor = (slot) => async (pid, t0, t1) => {
          if (slot.pid !== pid || !slot.w) {
            slot.w?.terminate();
            const pr = cur.record.probes.find((p) => Number(p.id) === pid);
            slot.w = new WorkerRPC(workerUrl("nwb-worker.js")); slot.pid = pid;
            const timeoutMs = Number(new URLSearchParams(self.location?.search || "").get("xhrTimeout")) || 0; // tests only
            slot.w.ready = slot.w.call("open", { key: "lfp", url: pr.url, series: pr.series || null, ahead: 8, timeoutMs });
          }
          const w = slot.w;
          // each request inside has its own time limit; this catches a worker that stopped altogether
          let timer;
          const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error("no answer for 5 minutes")), 300000); });
          try {
            await Promise.race([w.ready, limit]);
            return await Promise.race([w.call("lfp", { key: "lfp", t0, t1 }), limit]);
          } catch (e) {
            w.terminate(); if (slot.w === w) slot.w = null; // a fresh worker next time
            throw e;
          } finally { clearTimeout(timer); }
        };
        const onBlock = (size, skip) => {
          done++; if (skip) skipped++; bytes += size;
          if (!skip) {
            fetched++;
            const secs = (performance.now() - began) / 1000;
            // seconds of LFP per second of waiting, per reader
            if (secs > 2) cur.lfpSpeed = { lfpPerSecond: (fetched * LFP_BLOCK_S) / secs / SLOTS, measuredAt: Date.now(), probe: "download" };
          }
          progress({ done, skipped, bytes, failed, speed: cur.lfpSpeed?.lfpPerSecond ?? null });
        };
        let lastError = null;
        try {
          await Promise.all(slots.map(async (slot) => {
            const read = readerFor(slot);
            while (tasks.length && !job.stopped) {
              // stay on the same probe when possible (opening a file costs a few requests)
              const k = Math.max(0, tasks.findIndex((t) => t.pid === slot.pid));
              const task = tasks.splice(k, 1)[0];
              const keep = channels[task.pid] ? new Set(channels[task.pid].map(Number)) : null;
              const nFull = plan.probes.find((p) => p.id === task.pid)?.nch || 0;
              let ks = task.ks;
              for (let attempt = 1; ; attempt++) {
                const counted = new Set();
                try {
                  await cur.blocks.download(task.pid, ks, keep, nFull, read, (size, skip, k2) => { if (k2 != null) counted.add(k2); onBlock(size, skip); }, () => job.stopped);
                  break;
                } catch (e) {
                  lastError = e;
                  if (job.stopped) break;
                  // blocks already stored are kept; try the rest again
                  ks = ks.filter((x) => !counted.has(x));
                  if (attempt >= 4) {
                    failed += ks.length; done += ks.length;
                    progress({ done, failed });
                    break;
                  }
                  progress({ note: `a read failed (${e.message}); trying again` });
                  await new Promise((r) => setTimeout(r, 1500 * attempt));
                }
              }
            }
          }));
        } finally {
          slots.forEach((s) => s.w?.terminate());
        }
        if (job.stopped) progress({ step: "stopped" });
        else if (failed) throw new Error(`${failed * LFP_BLOCK_S} s of LFP could not be read (${lastError?.message || "network"}); everything else is stored. Press Download again to retry the rest`);
      });
    jobs.get(id).stop = () => { job.stopped = true; };
    return { job_id: id };
  },

  async cancelJob(id) { jobs.get(id)?.stop?.(); return { ok: true }; },

  // what each stimulus presentation looked like (read once from the session file, then kept)
  async stimulus(ds, sid) {
    const cur = await openSession(ds, sid);
    if (cur.stimulus) return cur.stimulus;
    const dir = dirOf(ds, sid);
    let text = await store.call("getText", { dir, name: "stimulus-v4.json" }).catch(() => null);
    if (!text) {
      let res;
      if (cur.record.sessionUrl) {
        const w = new WorkerRPC(workerUrl("nwb-worker.js"));
        try { await w.call("open", { key: "s", url: cur.record.sessionUrl }); res = await w.call("stimulus", { key: "s" }); } finally { w.terminate(); }
      } else res = demoStimulus(cur.record.info.stimulus || []);
      text = JSON.stringify(res);
      await store.call("putText", { dir, name: "stimulus-v4.json", text }).catch(() => null);
    }
    cur.stimulus = JSON.parse(text);
    return cur.stimulus;
  },

  // Raw data for the Python panel (web/js/python): whole tables and arrays, not the
  // screen-sized pieces the views use.
  async pyData(ds, sid, op, args = {}) {
    const cur = await openSession(ds, sid);
    const s = cur.session;
    if (op === "info") {
      return {
        meta: await s.meta(),
        running: { t: s.running.t, v: s.running.v },
        pupil: s.pupil ? { t: s.pupil.t, d: s.pupil.d } : null,
        events: s.events,
      };
    }
    if (op === "stimulus") {
      const st = await browserApi.stimulus(ds, sid);
      return { tables: st.tables.map((t) => ({ table: t.table, starts: t.starts, stops: t.stops, cols: t.cols })) };
    }
    if (op === "spikes") {
      const index = new Map(s.units.ids.map((id, k) => [Number(id), k]));
      const ks = args.units.map((id) => index.get(Number(id)));
      if (ks.some((k) => k === undefined)) throw new ApiError(404, "Unknown neuron id");
      const r = await cur.spikes.times(ks, +args.t0, +args.t1);
      const pr = await cur.spikes.progress();
      return { ...r, fraction: pr.fraction, wanted: pr.wanted };
    }
    if (op === "lfp") {
      const pid = Number(args.probe);
      const probe = s.probes.find((p) => p.id === pid);
      if (!probe?.lfp) throw new ApiError(404, `No LFP file for ${probe?.name || pid}`);
      const t0 = Math.max(0, +args.t0), t1 = Math.min(+args.t1, s.duration);
      const parts = [];
      let ids = null, fs = 0;
      // in 10 s pieces, keeping only the asked-for channels, so memory stays small
      for (let a = t0; a < t1; a += 10) {
        const L = await s.svc.lfp(pid, a, Math.min(t1, a + 10));
        if (!L.t.length || !L.nch) continue;
        const all = Array.from(L.ids, Number);
        if (!ids) {
          ids = args.channels ? args.channels.map(Number).filter((c) => all.includes(c)) : all;
          if (!ids.length) throw new ApiError(404, "None of those channels has LFP on this probe (see session.channels)");
          const bytes = ids.length * (t1 - t0) * (L.fs || 1250) * 4;
          if (bytes > 120e6) {
            throw new ApiError(413, `That is ${Math.round(bytes / 1e6)} MB of LFP; ask for fewer channels or a shorter time (up to ~120 MB per call).`);
          }
          fs = L.fs;
        }
        const col = new Map(all.map((id, j) => [id, j]));
        parts.push({ t: L.t, n: L.t.length, cols: ids.map((id) => col.get(id)), data: L.data });
      }
      if (!ids) return { message: await s._noLfpMessage(pid, probe.name, t0, t1) };
      const n = parts.reduce((x, p) => x + p.n, 0);
      const t = new Float64Array(n), data = new Float32Array(ids.length * n);
      let off = 0;
      for (const p of parts) {
        t.set(p.t, off);
        p.cols.forEach((j, c) => {
          const o = c * n + off;
          if (j === undefined) { data.fill(NaN, o, o + p.n); return; }
          const src = p.data.subarray(j * p.n, (j + 1) * p.n);
          for (let i = 0; i < p.n; i++) data[o + i] = src[i] * 1e6; // volts -> µV
        });
        off += p.n;
      }
      return { t, data, ids: Float64Array.from(ids), fs };
    }
    throw new ApiError(400, `unknown request ${op}`);
  },

  async meta(ds, sid) { return (await openSession(ds, sid)).session.meta(); },
  async overview(ds, sid) { return (await openSession(ds, sid)).session.overview(); },
  async traces(ds, sid, params) { return (await openSession(ds, sid)).session.traces(params); },
  async activity(ds, sid, params) { return (await openSession(ds, sid)).session.activity(params); },

  async meshes(ds, areas) {
    const folder = ds === "demo" ? "demo/meshes" : "atlas";
    let index;
    try {
      if (!meshIndex.has(folder)) {
        meshIndex.set(folder, fetch(new URL(`${folder}/index.json`, base)).then((r) => { if (!r.ok) throw new Error(); return r.json(); }));
      }
      index = await meshIndex.get(folder);
    } catch {
      meshIndex.delete(folder);
      return { meshes: [], missing: [{ acronym: "root", reason: "brain meshes are not part of this website build yet" }] };
    }
    // layers and sub-parts (DG-mo, VISp2/3, LGd-co) have no outline of their own: use the parent's
    const parentOf = (a) => [a, a.replace(/\d.*$/, ""), a.replace(/-[^-]*$/, ""), a.replace(/[-\d].*$/, "")].find((x) => x && index[x]) || a;
    const wanted = ["root", ...String(areas || "").split(",").filter(Boolean).map(parentOf)];
    const missing = [], entries = [];
    for (const a of [...new Set(wanted)]) {
      if (index[a]) entries.push(index[a]);
      else if (a !== "root") missing.push({ acronym: a, reason: "no mesh for this area" });
    }
    // six at a time (one by one took long for sessions with many areas)
    const out = new Array(entries.length);
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const k = next++;
        try { out[k] = await loadMesh(folder, entries[k]); } catch (e) { missing.push({ acronym: entries[k].acronym, reason: e.message }); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, entries.length) }, worker));
    return { meshes: out.filter(Boolean), missing };
  },
};
