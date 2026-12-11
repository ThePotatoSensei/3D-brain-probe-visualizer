// Stores a session's spike times on the device (Origin Private File System)
// and bins them on request. Spike times are kept as float32 seconds, one
// contiguous file in the same order as the NWB file (unit after unit).
//
// Messages: {id, op, args} -> {id, ok, result | error}

const BLOCK = 1 << 20; // spikes per download block
const S = 128;         // every S-th spike time is kept in memory as a search index

let handle = null;     // FileSystemSyncAccessHandle, or null when using memory
let memory = null;     // Float32Array fallback when OPFS is unavailable
let doneHandle = null;
let state = null;      // {dir, total, nBlocks, done: Uint8Array, index: Float64Array}

async function dirFor(path) {
  let d = await navigator.storage.getDirectory();
  for (const part of path.split("/").filter(Boolean)) d = await d.getDirectoryHandle(part, { create: true });
  return d;
}

function closeAll() {
  try { handle?.flush(); handle?.close(); } catch { /* ignore */ }
  try { doneHandle?.flush(); doneHandle?.close(); } catch { /* ignore */ }
  handle = doneHandle = memory = null;
  state = null;
}

const ops = {
  async init({ dir, total, index }) {
    closeAll();
    const nBlocks = Math.ceil(total / BLOCK);
    state = { dir, total, nBlocks, done: new Uint8Array(nBlocks), index: Float64Array.from(index), sample: new Float32Array(Math.ceil(total / S)).fill(NaN) };
    try {
      const d = await dirFor(dir);
      const fh = await d.getFileHandle("spikes.f32", { create: true });
      handle = await fh.createSyncAccessHandle();
      if (handle.getSize() !== total * 4) handle.truncate(total * 4);
      const dh = await d.getFileHandle("spikes.done", { create: true });
      doneHandle = await dh.createSyncAccessHandle();
      if (doneHandle.getSize() !== nBlocks) doneHandle.truncate(nBlocks);
      doneHandle.read(state.done, { at: 0 });
    } catch (e) {
      // no OPFS (old browser / private mode): keep everything in memory for this visit
      handle = null;
      memory = new Float32Array(total);
    }
    // search index for blocks already on the device (one pass over the file)
    const buf = new Float32Array(BLOCK);
    for (let k = 0; k < nBlocks; k++) {
      if (!state.done[k]) continue;
      const start = k * BLOCK, m = Math.min(BLOCK, total - start);
      const view = read(start, m, buf.subarray(0, m));
      sampleBlock(start, view);
    }
    return { nBlocks, done: countDone(), persistent: !!handle };
  },

  write({ block, data }) {
    const start = block * BLOCK;
    const f32 = data instanceof Float32Array ? data : Float32Array.from(data);
    if (handle) handle.write(f32, { at: start * 4 });
    else memory.set(f32, start);
    sampleBlock(start, f32);
    state.done[block] = 1;
    if (doneHandle) { doneHandle.write(new Uint8Array([1]), { at: block }); }
    return { done: countDone() };
  },

  flush() { handle?.flush(); doneHandle?.flush(); return true; },

  status() { return state ? { nBlocks: state.nBlocks, done: countDone(), doneMap: Array.from(state.done) } : null; },

  // counts [units.length × nBins] for units (indices into the unit table); NaN rows when not downloaded yet
  bin({ units, t0, dt, nBins }) {
    const out = new Float32Array(units.length * nBins);
    const t1 = t0 + dt * nBins;
    for (let r = 0; r < units.length; r++) {
      const u = units[r];
      const a = u === 0 ? 0 : state.index[u - 1], b = state.index[u];
      if (b <= a) continue;
      if (!rangeDone(a, b)) { out.fill(NaN, r * nBins, (r + 1) * nBins); continue; }
      const i0 = lowerBoundStored(a, b, t0);
      let i = i0;
      const CH = 4096;
      const buf = new Float32Array(CH);
      while (i < b) {
        const m = Math.min(CH, b - i);
        const view = read(i, m, buf);
        let stop = false;
        for (let k = 0; k < m; k++) {
          const t = view[k];
          if (t >= t1) { stop = true; break; }
          const j = Math.floor((t - t0) / dt);
          if (j >= 0 && j < nBins) out[r * nBins + j]++;
        }
        if (stop) break;
        i += m;
      }
    }
    return out;
  },

  // spike times of each unit between t0 and t1: {offsets, times, ready}
  times({ units, t0, t1 }) {
    const parts = [], ready = new Uint8Array(units.length);
    const offsets = new Uint32Array(units.length + 1);
    let total = 0;
    for (let r = 0; r < units.length; r++) {
      const u = units[r];
      const a = u === 0 ? 0 : state.index[u - 1], b = state.index[u];
      let part = new Float32Array(0);
      if (b > a && rangeDone(a, b)) {
        ready[r] = 1;
        const i0 = lowerBoundStored(a, b, t0), i1 = lowerBoundStored(i0, b, t1);
        part = new Float32Array(i1 - i0);
        if (i1 > i0) part.set(read(i0, i1 - i0, new Float32Array(i1 - i0)));
      } else if (b <= a) ready[r] = 1;
      parts.push(part);
      total += part.length;
      offsets[r + 1] = total;
    }
    const times = new Float32Array(total);
    parts.forEach((x, r) => times.set(x, offsets[r]));
    return { offsets, times, ready };
  },

  // population rate over the whole session (good units only), when everything is downloaded
  overview({ units, duration, nBins }) {
    const counts = new Float32Array(nBins);
    const dt = duration / nBins;
    const CH = 1 << 16;
    const buf = new Float32Array(CH);
    let used = 0;
    for (const u of units) {
      const a = u === 0 ? 0 : state.index[u - 1], b = state.index[u];
      if (b <= a || !rangeDone(a, b)) continue;
      used++;
      for (let i = a; i < b; i += CH) {
        const m = Math.min(CH, b - i);
        const view = read(i, m, buf);
        for (let k = 0; k < m; k++) {
          const j = Math.floor(view[k] / dt);
          if (j >= 0 && j < nBins) counts[j]++;
        }
      }
    }
    for (let j = 0; j < nBins; j++) counts[j] = used ? counts[j] / used / dt : 0;
    return counts;
  },

  close() { closeAll(); return true; },

  // small files (session metadata JSON) next to the spikes
  async putText({ dir, name, text }) {
    const d = await dirFor(dir);
    const fh = await d.getFileHandle(name, { create: true });
    const h = await fh.createSyncAccessHandle();
    const bytes = new TextEncoder().encode(text);
    h.truncate(0); h.write(bytes, { at: 0 }); h.flush(); h.close();
    return bytes.length;
  },

  async getText({ dir, name }) {
    try {
      const d = await dirFor(dir);
      const fh = await d.getFileHandle(name);
      const f = await fh.getFile();
      return await f.text();
    } catch { return null; }
  },

  // every stored session: {path, files: {name: bytes}}
  async listAll({ root }) {
    const out = [];
    let base;
    try { base = await dirFor(root); } catch { return out; }
    async function walk(d, path) {
      const files = {};
      let hasFiles = false;
      for await (const [name, h] of d.entries()) {
        if (h.kind === "file") {
          let size = 0;
          try { size = (await h.getFile()).size; } catch { /* locked */ }
          files[name] = size; hasFiles = true;
        } else await walk(h, `${path}/${name}`);
      }
      if (hasFiles) out.push({ path, files });
    }
    await walk(base, root);
    return out;
  },

  // binary files next to the spikes (downloaded LFP blocks)
  async putBin({ dir, name, data }) {
    const d = await dirFor(dir);
    const fh = await d.getFileHandle(name, { create: true });
    const h = await fh.createSyncAccessHandle();
    const bytes = new Uint8Array(data instanceof ArrayBuffer ? data : data.buffer);
    h.truncate(0); h.write(bytes, { at: 0 }); h.flush(); h.close();
    return bytes.length;
  },

  async getBin({ dir, name }) {
    try {
      const d = await dirFor(dir);
      const f = await (await d.getFileHandle(name)).getFile();
      return await f.arrayBuffer();
    } catch { return null; }
  },

  // names (and sizes) of files in a folder that start with `prefix`
  async listFiles({ dir, prefix = "" }) {
    const out = {};
    try {
      const d = await dirFor(dir);
      for await (const [name, h] of d.entries()) {
        if (h.kind !== "file" || !name.startsWith(prefix)) continue;
        let size = 0;
        try { size = (await h.getFile()).size; } catch { /* locked */ }
        out[name] = size;
      }
    } catch { /* none */ }
    return out;
  },

  async removeFiles({ dir, prefix }) {
    let n = 0;
    try {
      const d = await dirFor(dir);
      const names = [];
      for await (const [name, h] of d.entries()) if (h.kind === "file" && name.startsWith(prefix)) names.push(name);
      for (const name of names) { await d.removeEntry(name); n++; }
    } catch { /* none */ }
    return n;
  },

  async estimate() {
    try { const e = await navigator.storage.estimate(); return { usage: e.usage, quota: e.quota }; } catch { return null; }
  },

  async remove({ dir }) {
    if (state?.dir === dir) closeAll();
    const root = await navigator.storage.getDirectory();
    const parts = dir.split("/").filter(Boolean);
    let d = root;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
    await d.removeEntry(parts[parts.length - 1], { recursive: true });
    return true;
  },
};

function countDone() { let c = 0; for (const x of state.done) c += x; return c; }

function rangeDone(a, b) {
  for (let k = Math.floor(a / BLOCK); k <= Math.floor((b - 1) / BLOCK); k++) if (!state.done[k]) return false;
  return true;
}

function read(i, m, buf) {
  if (!handle) return memory.subarray(i, i + m);
  const view = buf.length === m ? buf : new Float32Array(buf.buffer, 0, m);
  handle.read(view, { at: i * 4 });
  return view;
}

const one = new Float32Array(1);
function valueAt(i) {
  if (!handle) return memory[i];
  handle.read(one, { at: i * 4 });
  return one[0];
}

function sampleBlock(start, values) {
  for (let j = Math.ceil(start / S); j * S < start + values.length; j++) state.sample[j] = values[j * S - start];
}

// first position in [a, b) with time >= t: search the in-memory index, then read
// at most S values from the file (instead of ~20 single-value reads)
const win = new Float32Array(S + 1);
function lowerBoundStored(a, b, t) {
  if (b <= a) return a;
  let lo = Math.ceil(a / S), hi = Math.floor((b - 1) / S) + 1; // sample indices with positions in [a, b)
  if (lo < hi && state.sample.subarray(lo, hi).some((x) => x !== x)) return lowerBoundSlow(a, b, t);
  while (lo < hi) { const m = (lo + hi) >> 1; if (state.sample[m] < t) lo = m + 1; else hi = m; }
  // answer lies between the previous sample and this one
  const from = Math.max(a, (lo - 1) * S), to = Math.min(b, lo * S + 1);
  const m = to - from;
  const view = read(from, m, win.subarray(0, m));
  let i = 0, j = m;
  while (i < j) { const k = (i + j) >> 1; if (view[k] < t) i = k + 1; else j = k; }
  return from + i;
}

function lowerBoundSlow(a, b, t) {
  let lo = a, hi = b;
  while (lo < hi) { const m = Math.floor((lo + hi) / 2); if (valueAt(m) < t) lo = m + 1; else hi = m; }
  return lo;
}

self.onmessage = async ({ data: { id, op, args } }) => {
  try {
    const result = await ops[op](args || {});
    const transfer = result instanceof ArrayBuffer ? [result] : result && ArrayBuffer.isView(result) ? [result.buffer] : [];
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e && e.message || e) });
  }
};
