// Tracks downloads started from anywhere in the page (opening a session,
// LFP fetched on demand, buttons in the Sessions tab), so every view shows
// the same progress. store.downloads is a snapshot keyed "dataset/session/piece".

import { api } from "./api.js?v=f7913d66e1";
import { store } from "./store.js?v=f7913d66e1";

const active = new Map(); // key -> {promise, state}

function publish() {
  const snap = {};
  for (const [k, v] of active) snap[k] = { ...v.state };
  store.set({ downloads: snap });
}

export const key = (ds, sid, piece) => `${ds}/${sid}/${piece}`;

export function downloadState(ds, sid, piece) {
  return store.get("downloads")?.[key(ds, sid, piece)] || null;
}

// Start (or join) the download of one piece. Resolves when it is on disk.
export function fetchPiece(ds, sid, piece) {
  const k = key(ds, sid, piece);
  const cur = active.get(k);
  if (cur && cur.state.status !== "error") return cur.promise;
  const entry = { state: { status: "starting", bytes: 0, error: null } };
  entry.promise = (async () => {
    try {
      const r = await api.download(ds, sid, [piece]);
      if (r.cached || !r.job_id) { entry.state = { status: "done", bytes: 0 }; publish(); return; }
      for (;;) {
        const j = await api.job(r.job_id);
        entry.state = { status: j.status, bytes: j.bytes || 0, error: j.error };
        publish();
        if (j.status === "done") return;
        if (j.status === "error") throw new Error(j.error || "download failed");
        await new Promise((res) => setTimeout(res, 700));
      }
    } catch (e) {
      entry.state = { status: "error", bytes: entry.state.bytes, error: e.message };
      publish();
      throw e;
    } finally {
      // forget finished downloads after a moment so the UI goes back to "cached"
      setTimeout(() => {
        if (active.get(k) === entry && entry.state.status !== "error") { active.delete(k); publish(); }
      }, 1500);
    }
  })();
  active.set(k, entry);
  publish();
  return entry.promise;
}
