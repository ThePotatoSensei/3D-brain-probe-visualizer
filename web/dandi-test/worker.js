// Feasibility test: read pieces of Allen NWB files straight from DANDI (S3)
// inside the browser, without downloading whole files.
//
// h5wasm (HDF5 compiled to WebAssembly) opens the remote file as a "lazy file":
// every read the HDF5 library makes becomes an HTTP range request for a
// 1 MB block, cached in memory. We count requests and bytes for each step.

self.importScripts("../vendor/h5wasm/h5wasm.js");

// ---------------------------------------------------------------- traffic counter
const stats = { requests: 0, bytes: 0 };
const origSend = XMLHttpRequest.prototype.send;
const origHeader = XMLHttpRequest.prototype.getResponseHeader;
XMLHttpRequest.prototype.send = function (...args) {
  stats.requests++;
  const out = origSend.apply(this, args); // synchronous inside the worker
  try {
    const r = this.response;
    if (r) stats.bytes += r.byteLength ?? r.length ?? 0;
  } catch { /* ignore */ }
  return out;
};
// S3 serves byte ranges, but browsers hide the Accept-Ranges header unless the
// server exposes it; without it the lazy file would fetch the whole file.
XMLHttpRequest.prototype.getResponseHeader = function (name) {
  const v = origHeader.call(this, name);
  if (v == null && String(name).toLowerCase() === "accept-ranges") return "bytes";
  return v;
};

const post = (msg) => self.postMessage(msg);
const log = (text) => post({ type: "log", text });

async function step(name, fn) {
  const r0 = stats.requests, b0 = stats.bytes, t0 = performance.now();
  post({ type: "running", name });
  let detail;
  try {
    detail = await fn();
  } catch (e) {
    post({ type: "step", name, ok: false, ms: performance.now() - t0, requests: stats.requests - r0, bytes: stats.bytes - b0, detail: String(e && e.message || e) });
    throw e;
  }
  post({ type: "step", name, ok: true, ms: performance.now() - t0, requests: stats.requests - r0, bytes: stats.bytes - b0, detail });
  return detail;
}

let FS = null, fileCount = 0;
async function openRemote(url) {
  if (!FS) {
    FS = (await h5wasm.ready).FS;
    try { FS.mkdir("/remote"); } catch { /* exists */ }
  }
  const name = `f${fileCount++}.nwb`;
  FS.createLazyFile("/remote", name, url, true, false);
  return new h5wasm.File(`/remote/${name}`, "r");
}

const num = (x) => (typeof x === "bigint" ? Number(x) : x);
const fmtMB = (b) => `${(b / 1048576).toFixed(1)} MB`;

function describe(ds) {
  const m = ds.metadata;
  const chunks = m.chunks ? `chunks ${m.chunks.join("×")}` : "contiguous";
  const comp = (ds.filters || []).map((f) => f.name || f.id).filter(Boolean).join("+") || "uncompressed";
  return `shape ${ds.shape?.join("×")}, ${chunks}, ${comp}`;
}

// first index i in [a, b) with ds[i] >= t (ds sorted within the range)
function lowerBound(ds, a, b, t) {
  let lo = a, hi = b;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (num(ds.slice([[mid, mid + 1]])[0]) < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

function findSeries(group, path = "", depth = 0) {
  if (!group || depth > 3 || typeof group.keys !== "function") return null;
  const keys = group.keys();
  if (keys.includes("data") && (keys.includes("timestamps") || keys.includes("starting_time"))) return { group, path };
  for (const k of keys) {
    const child = group.get(k);
    if (child && typeof child.keys === "function") {
      const hit = findSeries(child, `${path}/${k}`, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

async function run({ sessionUrl, lfpUrl, t0, duration, maxUnits }) {
  const t1 = t0 + duration;
  let session, lfp;

  if (sessionUrl) {
    await step("Open session file", async () => {
      session = await openRemote(sessionUrl);
      return `top level: ${session.keys().join(", ")}`;
    });

    const hasUnits = !!session.get("units/spike_times");
    if (!hasUnits) {
      post({ type: "step", name: "Spikes", ok: false, ms: 0, requests: 0, bytes: 0,
        detail: "This file has no neurons (no /units). It is probably a behaviour-only session: pick an \"ecephys\" file." });
    }
    if (hasUnits) await step("Read unit index (which spikes belong to which neuron)", () => {
      const idx = session.get("units/spike_times_index");
      const st = session.get("units/spike_times");
      self._idx = Array.from(idx.value, num);
      self._st = st;
      return `${self._idx.length} units, ${st.shape[0].toLocaleString()} spikes in total (whole dataset = ${fmtMB(st.shape[0] * 8)}). spike_times: ${describe(st)}`;
    });

    if (hasUnits) await step(`Option A: look up each neuron's spikes in the window (${maxUnits} neurons)`, () => {
      const idx = self._idx, st = self._st;
      const n = Math.min(idx.length, maxUnits || idx.length);
      let total = 0;
      const tStart = performance.now();
      for (let u = 0; u < n; u++) {
        const a = u === 0 ? 0 : idx[u - 1], b = idx[u];
        if (b <= a) continue;
        const i0 = lowerBound(st, a, b, t0), i1 = lowerBound(st, i0, b, t1);
        total += i1 - i0;
        if (u % 100 === 99) post({ type: "progress", text: `${u + 1}/${n} neurons, ${((performance.now() - tStart) / 1000).toFixed(1)} s` });
      }
      return `${n} neurons scanned, ${total} spikes in the window (${((performance.now() - tStart) / n).toFixed(0)} ms per neuron)`;
    });

    if (hasUnits) await step("Option B: download all spike times once, in big pieces", () => {
      const st = self._st, n = st.shape[0];
      const step = 4_000_000;
      const out = new Float64Array(n);
      const tStart = performance.now();
      for (let i = 0; i < n; i += step) {
        const part = st.slice([[i, Math.min(n, i + step)]]);
        out.set(Array.from(part, num), i);
        post({ type: "progress", text: `spike times ${Math.min(n, i + step).toLocaleString()} / ${n.toLocaleString()}, ${((performance.now() - tStart) / 1000).toFixed(1)} s` });
      }
      // with everything in memory, cutting any window is instant
      const idx = self._idx;
      let total = 0;
      const c0 = performance.now();
      for (let u = 0; u < idx.length; u++) {
        const a = u === 0 ? 0 : idx[u - 1], b = idx[u];
        let lo = a, hi = b;
        while (lo < hi) { const m = (lo + hi) >> 1; if (out[m] < t0) lo = m + 1; else hi = m; }
        let j = lo;
        while (j < b && out[j] < t1) j++;
        total += j - lo;
      }
      return `${n.toLocaleString()} spike times (${fmtMB(n * 8)} uncompressed). Then all ${idx.length} neurons' spikes in the window: ${total} spikes, cut in ${(performance.now() - c0).toFixed(0)} ms`;
    });

    await step("Read channel positions (CCF coordinates, brain areas)", () => {
      const el = session.get("general/extracellular_ephys/electrodes");
      if (!el) return "no electrodes table found";
      const keys = el.keys();
      const want = keys.filter((k) => /ccf|^x$|^y$|^z$|location|structure/i.test(k));
      const read = want.slice(0, 4).map((k) => `${k} (${el.get(k).shape?.[0]})`);
      for (const k of want.slice(0, 4)) el.get(k).value; // force the read
      return `columns read: ${read.join(", ") || "none matched"}. All columns: ${keys.join(", ")}`;
    });
  }

  if (lfpUrl) {
    await step("Open LFP file (one probe)", async () => {
      lfp = await openRemote(lfpUrl);
      return `top level: ${lfp.keys().join(", ")}`;
    });
    await step("Find the LFP series", () => {
      const acq = lfp.get("acquisition");
      const hit = findSeries(acq, "acquisition");
      if (!hit) throw new Error("no LFP series under /acquisition");
      self._lfp = hit;
      return `${hit.path}/data: ${describe(hit.group.get("data"))}`;
    });
    await step(`Read ${duration} s of LFP on all channels from t = ${t0} s`, () => {
      const g = self._lfp.group;
      const data = g.get("data");
      let i0, i1;
      if (g.keys().includes("timestamps")) {
        const ts = g.get("timestamps");
        i0 = lowerBound(ts, 0, ts.shape[0], t0);
        i1 = lowerBound(ts, i0, ts.shape[0], t1);
      } else {
        const start = num(g.get("starting_time").value);
        const rate = num(g.get("starting_time").attrs.rate?.value ?? 1250);
        i0 = Math.max(0, Math.round((t0 - start) * rate));
        i1 = Math.round((t1 - start) * rate);
      }
      const block = data.slice([[i0, i1], []]);
      const conv = num(data.attrs.conversion?.value ?? 1);
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < block.length; i++) { const v = num(block[i]) * conv; if (v < lo) lo = v; if (v > hi) hi = v; }
      return `${i1 - i0} samples × ${data.shape[1]} channels, range ${(lo * 1e6).toFixed(0)} to ${(hi * 1e6).toFixed(0)} µV`;
    });
    await step(`Read the next ${duration} s (as if playing)`, () => {
      const g = self._lfp.group;
      const data = g.get("data");
      const ts = g.keys().includes("timestamps") ? g.get("timestamps") : null;
      const rate = ts ? 0 : num(g.get("starting_time").attrs.rate?.value ?? 1250);
      const start = ts ? 0 : num(g.get("starting_time").value);
      const i0 = ts ? lowerBound(ts, 0, ts.shape[0], t1) : Math.round((t1 - start) * rate);
      const i1 = ts ? lowerBound(ts, i0, ts.shape[0], t1 + duration) : Math.round((t1 + duration - start) * rate);
      data.slice([[i0, i1], []]);
      return `${i1 - i0} samples`;
    });
  }

  post({ type: "done", requests: stats.requests, bytes: stats.bytes });
}

self.onmessage = (e) => {
  if (e.data?.type === "run") run(e.data).catch((err) => post({ type: "error", text: String(err && err.message || err) }));
};
