// Python (Pyodide) in its own thread, so a long analysis does not freeze the page.
//
// Messages from the page:  {type: "run", id, code, ctx}  {type: "res", rid, ok, value | error}
// Messages to the page:    {type: "status", text}  {type: "ready", version}
//                          {type: "out" | "err", text}  {type: "text" | "error", text}
//                          {type: "figure", png}  {type: "viewer", op, ...}
//                          {type: "req", rid, op, args}   (data the cell asked for)
//                          {type: "done", id, text}

const params = new URL(self.location.href).searchParams;
const PYODIDE_VERSION = "0.29.5"; // the newer 314.x line needs its packages from PyPI; 0.29 has them all in one place
const INDEX = params.get("index") || `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const PRELOAD = ["numpy", "pandas", "matplotlib"];

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

// data requests to the page, answered with {type: "res"}
let nextRid = 1;
const pending = new Map();
function request(op, args) {
  const rid = nextRid++;
  return new Promise((resolve, reject) => {
    pending.set(rid, { resolve, reject });
    post({ type: "req", rid, op, args: args && typeof args.toJs === "function" ? args.toJs() : args });
  });
}

function emit(kind, payload) {
  if (kind === "figure") {
    const png = payload.toJs ? payload.toJs() : payload;
    const copy = new Uint8Array(png); // own buffer, so it can be handed over
    post({ type: "figure", png: copy }, [copy.buffer]);
    payload.destroy?.();
  } else if (kind === "viewer") {
    const v = payload.toJs ? payload.toJs({ dict_converter: Object.fromEntries }) : payload;
    payload.destroy?.();
    post({ type: "viewer", ...v });
  } else post({ type: kind, text: String(payload) });
}

let py = null, bz = null;
const booting = (async () => {
  post({ type: "status", text: "Downloading Python (about 25 MB the first time, kept by the browser after that)…" });
  const { loadPyodide } = await import(`${INDEX}pyodide.mjs`);
  py = await loadPyodide({ indexURL: INDEX });
  py.setStdout({ batched: (text) => post({ type: "out", text }) });
  py.setStderr({ batched: (text) => post({ type: "err", text }) });
  post({ type: "status", text: "Loading numpy, pandas and matplotlib…" });
  await py.loadPackage(PRELOAD, { messageCallback: () => {} });
  const src = await (await fetch(new URL(`./brainviz.py${new URL(import.meta.url).search}`, import.meta.url))).text();
  py.FS.writeFile("/home/pyodide/brainviz.py", src);
  bz = py.pyimport("brainviz");
  bz._set_bridge(request, emit);
  post({ type: "ready", version: py.version, python: py.runPython("import sys; sys.version.split()[0]") });
})();
booting.catch((e) => post({ type: "fatal", text: `Python could not start: ${e.message || e}` }));

let queue = Promise.resolve();
async function run({ id, code, ctx }) {
  await booting;
  bz._set_context(py.toPy(ctx || {}));
  try {
    await py.loadPackagesFromImports(code, {
      messageCallback: (m) => { if (/^Loading /.test(m)) post({ type: "status", text: `${m}…` }); },
      errorCallback: (m) => post({ type: "err", text: m }),
    });
  } catch (e) { post({ type: "err", text: String(e.message || e) }); }
  post({ type: "status", text: "Running…" });
  let text = null;
  try { text = await bz._run(code); } catch (e) { post({ type: "error", text: String(e.message || e) }); }
  post({ type: "done", id, text: text ?? null });
}

self.onmessage = ({ data }) => {
  if (data.type === "res") {
    const p = pending.get(data.rid);
    if (!p) return;
    pending.delete(data.rid);
    if (data.ok) p.resolve(data.value); else p.reject(new Error(data.error));
  } else if (data.type === "run") {
    queue = queue.then(() => run(data));
  }
};
