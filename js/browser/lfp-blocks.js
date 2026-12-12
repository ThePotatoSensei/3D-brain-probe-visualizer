// LFP in fixed 5-second blocks.
//
// A block comes from (fastest first): memory, the blocks the person downloaded
// onto this device, or the Allen archive (streamed). Streamed blocks stay in
// memory for a while, so moving back and forth is instant, and the next block is
// fetched ahead of time. Downloaded blocks live next to the spike times as
// files named lfp_<probe>_b<k>.bin.

export const LFP_BLOCK_S = 5;
const MAGIC = 0x4c465031; // "LFP1"

export const blockName = (pid, k) => `lfp_${pid}_b${k}.bin`;
const parseName = (name) => {
  const m = /^lfp_(-?\d+)_b(\d+)\.bin$/.exec(name);
  return m ? { pid: Number(m[1]), k: Number(m[2]) } : null;
};

// block -> bytes: [magic, n, nch, 0] uint32, ids f64[nch], fs f64, t f64[n], data f32[nch*n] (channel-major)
export function encodeBlock(b, keep = null) {
  const cols = [];
  b.ids.forEach((id, j) => { if (!keep || keep.has(Number(id))) cols.push(j); });
  const n = b.t.length, nch = cols.length;
  const bytes = 16 + 8 * nch + 8 + 8 * n + 4 * nch * n;
  const buf = new ArrayBuffer(bytes);
  new Uint32Array(buf, 0, 4).set([MAGIC, n, nch, 0]);
  new Float64Array(buf, 16, nch).set(cols.map((j) => Number(b.ids[j])));
  new Float64Array(buf, 16 + 8 * nch, 1)[0] = b.fs || 1250;
  new Float64Array(buf, 24 + 8 * nch, n).set(b.t);
  const data = new Float32Array(buf, 24 + 8 * nch + 8 * n, nch * n);
  cols.forEach((j, c) => data.set(b.data.subarray(j * n, (j + 1) * n), c * n));
  return buf;
}

export function decodeBlock(buf) {
  const [magic, n, nch] = new Uint32Array(buf, 0, 4);
  if (magic !== MAGIC) throw new Error("not an LFP block");
  const ids = new Float64Array(buf, 16, nch);
  const fs = new Float64Array(buf, 16 + 8 * nch, 1)[0];
  const t = new Float64Array(buf, 24 + 8 * nch, n);
  const data = new Float32Array(buf, 24 + 8 * nch + 8 * n, nch * n);
  return { t, data, nch, ids, fs };
}

function lowerBound(a, x) {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; }
  return lo;
}

// join blocks (channels present in all of them) and cut to [t0, t1)
function assemble(blocks, t0, t1) {
  let ids = Array.from(blocks[0].ids, Number);
  for (const b of blocks.slice(1)) { const s = new Set(Array.from(b.ids, Number)); ids = ids.filter((id) => s.has(id)); }
  const parts = blocks.map((b) => {
    const a = lowerBound(b.t, t0), z = lowerBound(b.t, t1);
    const col = new Map(Array.from(b.ids, (id, j) => [Number(id), j]));
    return { b, a, z, col };
  });
  const n = parts.reduce((s, p) => s + (p.z - p.a), 0);
  const t = new Float64Array(n);
  const data = new Float32Array(ids.length * n);
  let off = 0;
  for (const { b, a, z, col } of parts) {
    const len = z - a, bn = b.t.length;
    t.set(b.t.subarray(a, z), off);
    ids.forEach((id, c) => {
      const j = col.get(id);
      data.set(b.data.subarray(j * bn + a, j * bn + z), c * n + off);
    });
    off += len;
  }
  return { t, data, nch: ids.length, ids: Float64Array.from(ids), fs: blocks[0].fs };
}

export class LfpBlocks {
  // store: the storage worker RPC; stream(pid, t0, t1) -> {t, data, nch, ids, fs}
  constructor({ dir, store, stream }) {
    this.dir = dir;
    this.store = store;
    this.stream = stream;
    this.mem = new Map();      // "pid:k" -> {block, bytes}; Map order = least recently used first
    this.memBytes = 0;
    this.budget = (navigator.deviceMemory && navigator.deviceMemory <= 4 ? 64 : 192) * 1e6;
    this.inflight = new Map(); // "pid:k" -> Promise
    this.stored = new Map();   // pid -> Map(k -> bytes)
    this.busy = new Map();     // pid -> number of reads waiting (prefetch waits for 0)
    this.lastRead = new Map(); // pid -> [k0, k1] of the last read
  }

  async init() {
    const files = await this.store.call("listFiles", { dir: this.dir, prefix: "lfp_" }).catch(() => ({}));
    for (const [name, size] of Object.entries(files)) {
      const p = parseName(name);
      if (!p) continue;
      if (!this.stored.has(p.pid)) this.stored.set(p.pid, new Map());
      this.stored.get(p.pid).set(p.k, size);
    }
  }

  storedFor(pid) {
    const m = this.stored.get(pid);
    if (!m) return { blocks: 0, bytes: 0, seconds: 0 };
    let bytes = 0; for (const b of m.values()) bytes += b;
    return { blocks: m.size, bytes, seconds: m.size * LFP_BLOCK_S };
  }

  forget(pid) { this.stored.delete(pid); for (const k of [...this.mem.keys()]) if (k.startsWith(`${pid}:`)) this._drop(k); }

  _drop(key) { const e = this.mem.get(key); if (e) { this.memBytes -= e.bytes; this.mem.delete(key); } }

  _remember(key, block) {
    const bytes = block.t.byteLength + block.data.byteLength;
    this._drop(key);
    this.mem.set(key, { block, bytes });
    this.memBytes += bytes;
    for (const k of this.mem.keys()) {
      if (this.memBytes <= this.budget || this.mem.size <= 4) break;
      this._drop(k);
    }
  }

  // one block, from wherever it is fastest
  block(pid, k) {
    const key = `${pid}:${k}`;
    const hit = this.mem.get(key);
    if (hit) { this.mem.delete(key); this.mem.set(key, hit); return Promise.resolve(hit.block); }
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = (async () => {
      let block = null;
      if (this.stored.get(pid)?.has(k)) {
        const buf = await this.store.call("getBin", { dir: this.dir, name: blockName(pid, k) }).catch(() => null);
        if (buf) try { block = decodeBlock(buf); } catch { block = null; }
      }
      if (!block) block = await this.stream(pid, k * LFP_BLOCK_S, (k + 1) * LFP_BLOCK_S);
      this._remember(key, block);
      return block;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  async read(pid, t0, t1) {
    const k0 = Math.max(0, Math.floor(t0 / LFP_BLOCK_S)), k1 = Math.max(k0, Math.ceil(t1 / LFP_BLOCK_S) - 1);
    this.busy.set(pid, (this.busy.get(pid) || 0) + 1);
    let blocks;
    try {
      blocks = await Promise.all(Array.from({ length: k1 - k0 + 1 }, (_, i) => this.block(pid, k0 + i)));
    } finally {
      this.busy.set(pid, this.busy.get(pid) - 1);
    }
    // stepping or playing forward: fetch the next block while nobody is waiting.
    // Not after a jump: the reader is shared, and a prefetch would make the
    // next jump wait behind it.
    const last = this.lastRead.get(pid);
    this.lastRead.set(pid, [k0, k1]);
    if (last && k0 >= last[0] && k0 <= last[1] + 1) setTimeout(() => this._prefetch(pid, [k1 + 1]), 0);
    const nonEmpty = blocks.filter((b) => b.t.length);
    if (!nonEmpty.length) return blocks[0];
    return assemble(nonEmpty, t0, t1);
  }

  async _prefetch(pid, ks) {
    for (const k of ks) {
      if (k < 0 || this.busy.get(pid) || this.mem.has(`${pid}:${k}`) || this.inflight.has(`${pid}:${k}`)) continue;
      try { await this.block(pid, k); } catch { return; }
    }
  }

  // Download blocks onto the device. keep: Set of channel ids to store (null = all
  // nFull channels). reader(pid, t0, t1) streams with its own worker, so viewing
  // is not blocked. Blocks already stored with the wanted channels are skipped.
  async download(pid, ks, keep, nFull, reader, onBlock, isStopped) {
    if (!this.stored.has(pid)) this.stored.set(pid, new Map());
    const have = this.stored.get(pid);
    // which blocks still need fetching, and with which channels
    const todo = [];
    for (const k of ks) {
      if (isStopped()) return;
      let want = keep;
      if (have.has(k)) {
        const buf = await this.store.call("getBin", { dir: this.dir, name: blockName(pid, k) }).catch(() => null);
        if (buf) {
          const old = decodeBlock(buf);
          const oldIds = new Set(Array.from(old.ids, Number));
          const enough = keep ? [...keep].every((id) => oldIds.has(id)) : old.nch >= nFull;
          if (enough) { onBlock(0, true, k); continue; }
          if (keep) want = new Set([...keep, ...oldIds]);
        }
      }
      todo.push({ k, want });
    }
    // read runs of up to 6 neighbouring blocks (30 s) per request
    for (let i = 0; i < todo.length;) {
      if (isStopped()) return;
      let j = i + 1;
      while (j < todo.length && j - i < 6 && todo[j].k === todo[j - 1].k + 1) j++;
      const run = todo.slice(i, j);
      const k0 = run[0].k, k1 = run[run.length - 1].k;
      const full = await reader(pid, k0 * LFP_BLOCK_S, (k1 + 1) * LFP_BLOCK_S);
      for (const { k, want } of run) {
        const part = full.t.length ? assemble([full], k * LFP_BLOCK_S, (k + 1) * LFP_BLOCK_S) : full;
        // nothing recorded in this block (before/after the LFP file, or a gap): store nothing
        if (!part.t.length) { onBlock(0, true, k); continue; }
        const buf = encodeBlock(part, want);
        const size = buf.byteLength;
        await this.store.call("putBin", { dir: this.dir, name: blockName(pid, k), data: buf }, [buf]);
        have.set(k, size);
        this._drop(`${pid}:${k}`); // re-read the stored copy next time
        onBlock(size, false, k);
      }
      i = j;
    }
  }
}
