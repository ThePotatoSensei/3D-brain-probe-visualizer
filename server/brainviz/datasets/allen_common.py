"""Shared code for the Allen Visual Coding and Visual Behavior adapters.

AllenSDK handles downloads and metadata tables. Large LFP files are read
directly with h5py in time slices, because AllenSDK's get_lfp() loads a whole
probe (several GB) into memory.
"""

from __future__ import annotations

import threading
from pathlib import Path

import numpy as np

from ..cache import FolderWatcher, folder_files
from .base import Channels, Dataset, DatasetUnavailable, NotCached, SessionData, Stimulus, Units


def col(df, *names, default=np.nan):
    """First existing column among names as a numpy array (or default)."""
    for n in names:
        if n in getattr(df, "columns", []):
            return df[n].to_numpy()
    if getattr(df.index, "name", None) in names:
        return df.index.to_numpy()
    return np.full(len(df), default)


def str_list(values) -> list:
    out = []
    for v in values:
        if v is None or (isinstance(v, float) and np.isnan(v)):
            out.append("")
        else:
            out.append(str(v))
    return out


def row_ids(df, *names) -> np.ndarray:
    """Ids from an 'id'-like column when present, else from the index."""
    for n in names:
        if n in df.columns:
            return df[n].to_numpy().astype(np.int64)
    return df.index.to_numpy().astype(np.int64)


def ccf(values) -> np.ndarray:
    a = np.asarray(values, dtype=float)
    return np.where((a > 0) & np.isfinite(a), a, np.nan)


def depth_index_from(df, probe_ids, dv) -> np.ndarray:
    """Position along the probe (0 = deepest/tip)."""
    vert = col(df, "probe_vertical_position")
    out = np.zeros(len(probe_ids), np.int64)
    for pid in np.unique(probe_ids):
        m = probe_ids == pid
        key = vert[m] if np.isfinite(vert[m]).any() else -np.nan_to_num(dv[m])
        order = np.argsort(np.argsort(key, kind="stable"), kind="stable")
        out[m] = order
    return out


class LfpFile:
    """Time-sliced reader for an Allen probe LFP NWB file."""

    def __init__(self, path: Path, probe_id: int):
        import h5py

        self.path = Path(path)
        self.f = h5py.File(self.path, "r")
        name = f"acquisition/probe_{probe_id}_lfp/probe_{probe_id}_lfp_data"
        if name in self.f:
            grp = self.f[name]
        else:
            grp = self._find_series(self.f["acquisition"])
        self.data = grp["data"]
        self.ts = grp["timestamps"]
        self.conversion = float(self.data.attrs.get("conversion", 1.0))
        self.channel_ids = self.f["general/extracellular_ephys/electrodes/id"][:].astype(np.int64)
        self._lock = threading.Lock()

    @staticmethod
    def _find_series(acq):
        for key in acq:
            g = acq[key]
            if hasattr(g, "keys"):
                if "data" in g and "timestamps" in g:
                    return g
                for sub in g:
                    h = g[sub]
                    if hasattr(h, "keys") and "data" in h and "timestamps" in h:
                        return h
        raise KeyError("No LFP series found in file")

    def _index(self, t: float) -> int:
        lo, hi = 0, self.ts.shape[0]
        while lo < hi:
            mid = (lo + hi) // 2
            if self.ts[mid] < t:
                lo = mid + 1
            else:
                hi = mid
        return lo

    def read(self, t0, t1, channel_ids=None):
        with self._lock:
            i0, i1 = self._index(t0), self._index(t1)
            t = self.ts[i0:i1].astype(np.float64)
            block = self.data[i0:i1, :].astype(np.float32) * self.conversion
        ids = self.channel_ids
        data = block.T
        if channel_ids is not None:
            want = np.isin(ids, np.asarray(channel_ids))
            data, ids = data[want], ids[want]
        return t, data, ids

    def close(self):
        try:
            self.f.close()
        except Exception:  # noqa: BLE001
            pass


class AllenSession(SessionData):
    """Session built from AllenSDK tables + direct LFP file access."""

    def __init__(self, dataset, session_id, label, *, channels, units, spike_times, probes,
                 running, pupil, stimulus, events, lfp_paths, lfp_fs):
        self.dataset = dataset
        self.session_id = str(session_id)
        self.label = label
        self.channels = channels
        self.units = units
        self.spike_times = spike_times
        self.probes = probes
        self._running = running
        self._pupil = pupil
        self.stimulus = stimulus
        self.events = events
        self._lfp_paths = lfp_paths  # probe id -> Path or None
        self.lfp_fs = lfp_fs
        self._lfp_files: dict[int, LfpFile] = {}
        ends = [running[0][-1] if len(running[0]) else 0.0]
        ends += [st[-1] for st in spike_times.values() if len(st)]
        if len(stimulus.stops):
            ends.append(float(np.nanmax(stimulus.stops)))
        self.duration = float(max(ends))

    def lfp_available(self, probe_id):
        p = self._lfp_paths.get(int(probe_id))
        return bool(p and Path(p).exists())

    def _lfp_file(self, probe_id):
        if probe_id not in self._lfp_files:
            self._lfp_files[probe_id] = LfpFile(self._lfp_paths[probe_id], probe_id)
        return self._lfp_files[probe_id]

    def lfp_channel_ids(self, probe_id):
        probe_id = int(probe_id)
        if not self.lfp_available(probe_id):
            return None
        return self._lfp_file(probe_id).channel_ids

    def lfp(self, probe_id, t0, t1, channel_ids=None):
        probe_id = int(probe_id)
        if not self.lfp_available(probe_id):
            name = next((p["name"] for p in self.probes if p["id"] == probe_id), probe_id)
            raise NotCached(f"lfp_{probe_id}", f"LFP for {name} is not downloaded")
        return self._lfp_file(probe_id).read(t0, t1, channel_ids)

    def running(self):
        return self._running

    def pupil(self):
        return self._pupil

    def close(self):
        for f in self._lfp_files.values():
            f.close()
        self._lfp_files.clear()


def build_stimulus(df, name_cols=("stimulus_name",), stop_cols=("stop_time", "end_time")) -> Stimulus:
    starts = col(df, "start_time").astype(float)
    stops = col(df, *stop_cols).astype(float)
    stops = np.where(np.isfinite(stops), stops, starts + 0.25)
    names = str_list(col(df, *name_cols, default=None))
    block = str_list(col(df, "stimulus_block_name", "stimulus_name", default=None))
    change = col(df, "is_change", default=False)
    change = np.asarray([bool(x) if x == x else False for x in change])
    omitted = col(df, "omitted", default=False)
    omitted = np.asarray([bool(x) if x == x else False for x in omitted])
    skip = np.asarray([n in ("spontaneous", "invalid_presentation", "") for n in block]) | omitted
    order = np.argsort(starts)
    # epochs: consecutive runs of the same block name
    epochs = []
    for i in order:
        name = block[i] or "unknown"
        if epochs and epochs[-1]["name"] == name and starts[i] - epochs[-1]["stop"] < 5.0:
            epochs[-1]["stop"] = float(max(epochs[-1]["stop"], stops[i]))
        else:
            epochs.append({"start": float(starts[i]), "stop": float(stops[i]), "name": name})
    keep = order[~skip[order]]
    return Stimulus(
        starts=starts[keep], stops=stops[keep], names=[names[i] for i in keep],
        is_change=change[keep], epochs=epochs,
    )


def build_units(units_df, channels: Channels) -> Units:
    ids = row_ids(units_df, "unit_id", "id")
    peak = col(units_df, "peak_channel_id").astype(np.int64)
    pos = {int(c): i for i, c in enumerate(channels.ids)}
    idx = np.asarray([pos.get(int(c), -1) for c in peak])
    probe_ids = np.asarray([channels.probe_ids[i] if i >= 0 else -1 for i in idx], np.int64)
    areas = [channels.areas[i] if i >= 0 else "" for i in idx]
    return Units(
        ids=ids,
        channel_ids=peak,
        probe_ids=probe_ids,
        areas=areas,
        isi_violations=col(units_df, "isi_violations").astype(float),
        presence_ratio=col(units_df, "presence_ratio").astype(float),
        amplitude_cutoff=col(units_df, "amplitude_cutoff").astype(float),
    )


def build_channels(df, area_cols) -> Channels:
    ids = row_ids(df, "ecephys_channel_id", "channel_id", "id")
    probe_ids = col(df, "probe_id", "ecephys_probe_id").astype(np.int64)
    ap = ccf(col(df, "anterior_posterior_ccf_coordinate"))
    dv = ccf(col(df, "dorsal_ventral_ccf_coordinate"))
    lr = ccf(col(df, "left_right_ccf_coordinate"))
    areas = str_list(col(df, *area_cols, default=None))
    return Channels(ids=ids, probe_ids=probe_ids, ap=ap, dv=dv, lr=lr, areas=areas,
                    depth_index=depth_index_from(df, probe_ids, dv))


class AllenDataset(Dataset):
    """Base for the two Allen datasets: import checks, file tracking, meshes."""

    sdk_module = "allensdk"

    def __init__(self, registry):
        super().__init__(registry)
        self._cache = None
        self._import_error = None
        self._lock = threading.RLock()
        self._meshes = None

    def status(self):
        s = super().status()
        try:
            import importlib.util

            if importlib.util.find_spec("allensdk") is None:
                raise ImportError("allensdk is not installed")
            if importlib.util.find_spec("h5py") is None:
                raise ImportError("h5py is not installed")
        except ImportError as e:
            s["available"] = False
            s["reason"] = f"{e}. Install with: pip install -e '.[allen]' (Python 3.9-3.11)."
        return s

    def require(self):
        st = self.status()
        if not st["available"]:
            raise DatasetUnavailable(st["reason"])

    def mesh_provider(self):
        from ..meshes import AllenMeshes

        if self._meshes is None:
            self._meshes = AllenMeshes(self.registry.root, self.registry)
        return self._meshes

    def _track(self, session_id, piece, label, fn, progress, extra_files=()):
        """Run fn() and record the files it created under this dataset's folder."""
        root = self.dataset_dir()
        before = folder_files(root)
        with FolderWatcher(root, lambda b: progress(bytes=b)):
            fn()
        after = folder_files(root)
        new = [
            k for k in after
            if (k not in before or after[k] != before.get(k))
            # metadata tables and manifests are shared by all sessions: never delete them with one
            and "/" in k.replace("\\", "/")
            and "project_metadata" not in k
            and "manifest" not in k.lower()
        ]
        files = [str((root / k).relative_to(self.registry.root)) for k in new]
        for p in extra_files:
            p = Path(p).resolve()
            if p.exists() and self.registry.root.resolve() in p.parents:
                files.append(str(p.relative_to(self.registry.root.resolve())))
        if not files:
            raise RuntimeError(f"Download of {piece} produced no files")
        self.registry.add(self.key, session_id, piece, label, files)
