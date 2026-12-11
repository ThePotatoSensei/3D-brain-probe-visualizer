"""FastAPI app: JSON API under /api and the web page at /."""

from __future__ import annotations

import threading
from collections import OrderedDict

from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from . import __version__
from .cache import CacheRegistry
from .config import Config, web_dir
from .datasets import ALL, DatasetUnavailable, NotCached
from .encode import enc
from .jobs import Jobs
from .meshes import SKIP_AREAS
from .views import SessionView

MAX_OPEN_SESSIONS = 2


class State:
    def __init__(self, config: Config):
        self.config = config
        self.registry = CacheRegistry(config.cache_dir)
        self.jobs = Jobs()
        self.datasets = {cls.key: cls(self.registry) for cls in ALL}
        self._sessions: OrderedDict = OrderedDict()
        self._meshes: dict = {}
        self._lock = threading.RLock()

    def dataset(self, key):
        if key not in self.datasets:
            raise HTTPException(404, f"Unknown dataset '{key}'")
        return self.datasets[key]

    def view(self, ds_key, sid) -> SessionView:
        k = (ds_key, str(sid))
        with self._lock:
            if k in self._sessions:
                self._sessions.move_to_end(k)
                return self._sessions[k]
        view = SessionView(self.dataset(ds_key).open_session(sid))
        with self._lock:
            self._sessions[k] = view
            while len(self._sessions) > MAX_OPEN_SESSIONS:
                _, old = self._sessions.popitem(last=False)
                old.s.close()
        return view

    def forget(self, ds_key, sid):
        with self._lock:
            v = self._sessions.pop((ds_key, str(sid)), None)
            if v:
                v.s.close()

    def mesh(self, ds_key, acronym):
        k = (ds_key, acronym)
        with self._lock:
            if k in self._meshes:
                return self._meshes[k]
        prov = self.dataset(ds_key).mesh_provider()
        m = prov.root() if acronym == "root" else prov.area(acronym)
        if m is not None:
            m = {
                "acronym": m["acronym"],
                "name": m["name"],
                "color": [int(c) for c in m["color"]],
                "vertices": enc(m["vertices"]),
                "faces": enc(m["faces"], "u32"),
            }
        with self._lock:
            self._meshes[k] = m
        return m


def create_app(cache_dir=None) -> FastAPI:
    state = State(Config.from_env(cache_dir))
    app = FastAPI(title="brainviz", version=__version__)
    app.state.bv = state

    @app.exception_handler(NotCached)
    async def _not_cached(_req: Request, e: NotCached):
        return JSONResponse(status_code=409, content={"detail": str(e), "piece": e.piece})

    @app.exception_handler(DatasetUnavailable)
    async def _unavailable(_req: Request, e: DatasetUnavailable):
        return JSONResponse(status_code=503, content={"detail": str(e)})

    @app.exception_handler(KeyError)
    async def _missing(_req: Request, e: KeyError):
        return JSONResponse(status_code=404, content={"detail": str(e).strip("'\"")})

    # ------------------------------------------------------------------ info
    @app.get("/api/status")
    def status():
        return {
            "version": __version__,
            "cache_dir": str(state.config.cache_dir),
            "datasets": [d.status() for d in state.datasets.values()],
        }

    @app.get("/api/datasets/{ds}/sessions")
    def sessions(ds: str):
        try:
            return {"sessions": state.dataset(ds).list_sessions()}
        except DatasetUnavailable:
            raise
        except HTTPException:
            raise
        except Exception as e:  # noqa: BLE001 - e.g. no internet on first listing
            raise HTTPException(502, f"Could not list sessions: {type(e).__name__}: {e}") from e

    @app.get("/api/datasets/{ds}/sessions/{sid}/pieces")
    def pieces(ds: str, sid: str):
        return {"pieces": state.dataset(ds).pieces(sid)}

    # ------------------------------------------------------------- downloads
    @app.post("/api/datasets/{ds}/sessions/{sid}/download")
    def download(ds: str, sid: str, body: dict = Body(...)):
        dataset = state.dataset(ds)
        keys = [str(k) for k in body.get("pieces", [])]
        if not keys:
            raise HTTPException(400, "No pieces selected")
        known = {p["key"] for p in dataset.pieces(sid)}
        unknown = [k for k in keys if k not in known]
        if unknown:
            raise HTTPException(400, f"Unknown pieces: {', '.join(unknown)}")
        # already downloaded, or already being downloaded: nothing new to start
        keys = [k for k in keys if not state.registry.is_cached(ds, sid, k)]
        if not keys:
            return {"job_id": None, "cached": True}
        running = {state.jobs.find_active(ds, sid, k) for k in keys}
        if len(running) == 1 and None not in running:
            return {"job_id": running.pop(), "cached": False}
        keys = [k for k in keys if state.jobs.find_active(ds, sid, k) is None]
        # session file first, so the page can open it while LFP keeps downloading
        keys.sort(key=lambda k: (k != "session", k))
        job_id = state.jobs.submit(
            f"{dataset.label} {sid}",
            lambda progress: dataset.download(sid, keys, progress),
            dataset=ds, session_id=str(sid), pieces=keys,
        )
        return {"job_id": job_id, "cached": False}

    @app.get("/api/jobs")
    def jobs():
        return {"jobs": state.jobs.list()}

    @app.get("/api/jobs/{job_id}")
    def job(job_id: str):
        j = state.jobs.get(job_id)
        if not j:
            raise HTTPException(404, "Unknown job")
        return j

    # ----------------------------------------------------------------- cache
    @app.get("/api/cache")
    def cache():
        entries = state.registry.list()
        return {
            "cache_dir": str(state.config.cache_dir),
            "entries": entries,
            "total_bytes": sum(e["bytes"] for e in entries),
        }

    @app.post("/api/cache/delete")
    def cache_delete(body: dict = Body(...)):
        keys = [str(k) for k in body.get("keys", [])]
        for k in keys:
            parts = k.split("/")
            if len(parts) >= 2:
                state.forget(parts[0], parts[1])
        removed = state.registry.delete(keys)
        return {"removed": removed}

    # --------------------------------------------------------------- session
    @app.get("/api/datasets/{ds}/sessions/{sid}/meta")
    def meta(ds: str, sid: str):
        return state.view(ds, sid).meta()

    @app.get("/api/datasets/{ds}/sessions/{sid}/overview")
    def overview(ds: str, sid: str, points: int = 2000):
        return state.view(ds, sid).overview(max(100, min(points, 10000)))

    @app.get("/api/datasets/{ds}/sessions/{sid}/traces")
    def traces(ds: str, sid: str, t0: float, t1: float, lfp: str = "", areas: str = "",
               band: str = "none", width: int = 1200, good_only: bool = True,
               spike_channels: str = "", spike_radius: int = 2, spectro: str = "", run_max: float = 5.0):
        if t1 - t0 > 120:
            raise HTTPException(400, "Window too long (max 120 s)")
        lfp_ids = [int(x) for x in lfp.split(",") if x.strip()]
        area_list = [a for a in areas.split(",") if a.strip()]
        spike_ids = [int(x) for x in spike_channels.split(",") if x.strip()]
        return state.view(ds, sid).traces(t0, t1, lfp_ids, area_list, band, min(max(width, 100), 4000), good_only,
                                          spike_channels=spike_ids, spike_radius=max(0, min(spike_radius, 20)),
                                          spectro=[int(x) for x in spectro.split(",") if x.strip()], run_max=run_max)

    @app.get("/api/datasets/{ds}/sessions/{sid}/stimulus")
    def stimulus(ds: str, sid: str):
        st = state.view(ds, sid).s.stimulus
        return {"tables": [{"table": "stimulus", "starts": [float(x) for x in st.starts], "stops": [float(x) for x in st.stops],
                            "cols": {"stimulus_name": [str(n) for n in st.names]}}], "templates": {}}

    @app.get("/api/datasets/{ds}/sessions/{sid}/activity")
    def activity(ds: str, sid: str, t0: float, t1: float, bin: float = 0.02, mode: str = "spikes",
                 band: str = "ripple", good_only: bool = True, spread: float = 60.0):
        if t1 - t0 > 120:
            raise HTTPException(400, "Window too long (max 120 s)")
        if mode not in ("spikes", "lfp"):
            raise HTTPException(400, "mode must be 'spikes' or 'lfp'")
        return state.view(ds, sid).activity(t0, t1, bin, mode, band, good_only, spread)

    # ---------------------------------------------------------------- meshes
    @app.get("/api/datasets/{ds}/meshes")
    def meshes(ds: str, areas: str = ""):
        wanted = ["root"] + [a for a in dict.fromkeys(areas.split(",")) if a and a not in SKIP_AREAS]
        out, missing = [], []
        for a in wanted:
            try:
                m = state.mesh(ds, a)
            except DatasetUnavailable:
                raise
            except Exception as e:  # noqa: BLE001 - e.g. offline before meshes were cached
                missing.append({"acronym": a, "reason": f"{type(e).__name__}: {e}"})
                continue
            if m is None:
                missing.append({"acronym": a, "reason": "no mesh for this area"})
            else:
                out.append(m)
        return {"meshes": out, "missing": missing}

    # ---------------------------------------------------------------- page
    app.mount("/", StaticFiles(directory=str(web_dir()), html=True), name="web")
    return app
