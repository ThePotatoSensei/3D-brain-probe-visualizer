// Thin client for the Python server's JSON API.

export class ApiError extends Error {
  constructor(status, detail, piece) {
    super(detail || `HTTP ${status}`);
    this.status = status;
    this.piece = piece;
  }
}

async function request(path, { method = "GET", body, signal } = {}) {
  const res = await fetch(path, {
    method,
    signal,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let detail = res.statusText, piece;
    try {
      const j = await res.json();
      detail = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail);
      piece = j.piece;
    } catch { /* not JSON */ }
    throw new ApiError(res.status, detail, piece);
  }
  return res.json();
}

function qs(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    p.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  return p.toString();
}

const ds = (d, s) => `/api/datasets/${encodeURIComponent(d)}/sessions/${encodeURIComponent(s)}`;

const serverApi = {
  kind: "server",
  status: () => request("/api/status"),
  sessions: (d) => request(`/api/datasets/${encodeURIComponent(d)}/sessions`),
  pieces: (d, s) => request(`${ds(d, s)}/pieces`),
  download: (d, s, pieces) => request(`${ds(d, s)}/download`, { method: "POST", body: { pieces } }),
  job: (id) => request(`/api/jobs/${id}`),
  jobs: () => request("/api/jobs"),
  cache: () => request("/api/cache"),
  deleteCache: (keys) => request("/api/cache/delete", { method: "POST", body: { keys } }),
  meta: (d, s) => request(`${ds(d, s)}/meta`),
  overview: (d, s) => request(`${ds(d, s)}/overview`),
  traces: (d, s, params, signal) => request(`${ds(d, s)}/traces?${qs(params)}`, { signal }),
  stimulus: (d, s) => request(`${ds(d, s)}/stimulus`),
  activity: (d, s, params, signal) => request(`${ds(d, s)}/activity?${qs(params)}`, { signal }),
  meshes: (d, areas) => request(`/api/datasets/${encodeURIComponent(d)}/meshes?${qs({ areas })}`),
};

// Two backends with the same calls:
// - "server": the Python server (brainviz command) answers under /api
// - "browser": the website version, reading Allen data straight from DANDI
// The page picks the server when one answers, otherwise the browser backend.
// Force one with ?backend=browser or ?backend=server.
let chosen = null;
async function backend() {
  if (chosen) return chosen;
  chosen = (async () => {
    const forced = new URLSearchParams(location.search).get("backend");
    if (forced !== "browser") {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2500);
        const r = await fetch("/api/status", { signal: ctrl.signal });
        clearTimeout(timer);
        if (r.ok && (r.headers.get("content-type") || "").includes("json")) return serverApi;
      } catch { /* no server */ }
      if (forced === "server") return serverApi;
    }
    const { browserApi } = await import("./browser/backend.js");
    return browserApi;
  })();
  return chosen;
}

export const api = new Proxy({}, {
  get(_t, name) {
    if (name === "then") return undefined;
    return async (...args) => (await backend())[name](...args);
  },
});

export async function backendKind() { return (await backend()).kind; }

// Decode {dtype, shape, b64} arrays sent by the server (typed arrays pass through).
const CTORS = { f32: Float32Array, f64: Float64Array, u32: Uint32Array, i32: Int32Array, u8: Uint8Array };
export function dec(obj) {
  if (!obj) return null;
  if (ArrayBuffer.isView(obj)) return obj;
  const bin = atob(obj.b64);
  const buf = new ArrayBuffer(bin.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i);
  const arr = new CTORS[obj.dtype](buf);
  arr.shape = obj.shape;
  return arr;
}

// does the active backend offer this call? (the website has a few the server does not)
export async function supports(name) { return typeof (await backend())[name] === "function"; }
