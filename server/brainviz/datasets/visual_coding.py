"""Allen Brain Observatory: Visual Coding - Neuropixels (EcephysProjectCache)."""

from __future__ import annotations

from functools import partial
from pathlib import Path

import numpy as np

from .allen_common import (
    AllenDataset,
    AllenSession,
    build_channels,
    build_stimulus,
    build_units,
    col,
)
from .base import NotCached

# Keep every unit; the page decides what to hide (quality toggle).
ALL_UNITS = dict(
    filter_by_validity=False,
    amplitude_cutoff_maximum=np.inf,
    presence_ratio_minimum=-np.inf,
    isi_violations_maximum=np.inf,
)


class VisualCodingDataset(AllenDataset):
    key = "visual_coding"
    label = "Visual Coding"
    description = "Allen Brain Observatory Visual Coding - Neuropixels: passive viewing of visual stimuli."

    def cache(self):
        self.require()
        with self._lock:
            if self._cache is None:
                from allensdk.brain_observatory.ecephys.ecephys_project_cache import EcephysProjectCache

                self._cache = EcephysProjectCache.from_warehouse(
                    manifest=str(self.dataset_dir() / "manifest.json")
                )
            return self._cache

    def _session_path(self, sid) -> Path:
        c = self.cache()
        return Path(c.get_cache_path(None, c.SESSION_NWB_KEY, int(sid), int(sid)))

    def _lfp_path(self, sid, pid) -> Path:
        c = self.cache()
        return Path(c.get_cache_path(None, c.PROBE_LFP_NWB_KEY, int(sid), int(pid)))

    def _probes(self, sid):
        probes = self.cache().get_probes()
        return probes[probes["ecephys_session_id"] == int(sid)]

    def list_sessions(self):
        table = self.cache().get_session_table()
        out = []
        for sid, row in table.iterrows():
            areas = row.get("ecephys_structure_acronyms", [])
            areas = [a for a in (areas if isinstance(areas, (list, tuple, np.ndarray)) else []) if isinstance(a, str)]
            out.append({
                "id": str(sid),
                "label": f"{sid} · {row.get('session_type', '')}",
                "session_type": row.get("session_type", ""),
                "genotype": row.get("full_genotype", ""),
                "areas": sorted(areas),
                "n_probes": int(row.get("probe_count", 0) or 0),
                "n_units": int(row.get("unit_count", 0) or 0),
                "duration": None,
                "cached": self.registry.is_cached(self.key, sid, "session"),
            })
        return out

    def pieces(self, session_id):
        sid = str(session_id)
        out = [{
            "key": "session",
            "label": "Spikes, running, pupil and stimuli (session file)",
            "kind": "session",
            "est_bytes": None,
            "cached": self.registry.is_cached(self.key, sid, "session"),
        }]
        for pid, row in self._probes(sid).iterrows():
            if "has_lfp_data" in row and not bool(row["has_lfp_data"]):
                continue
            name = row.get("description", row.get("name", str(pid)))
            out.append({
                "key": f"lfp_{pid}",
                "label": f"LFP · {name}",
                "kind": "lfp",
                "probe_id": int(pid),
                "est_bytes": None,
                "cached": self.registry.is_cached(self.key, sid, f"lfp_{pid}"),
            })
        return out

    def download(self, session_id, piece_keys, progress):
        from allensdk.api.warehouse_cache.caching_utilities import one_file_call_caching

        sid = int(session_id)
        c = self.cache()
        for n, key in enumerate(piece_keys):
            progress(step=f"{key} ({n + 1}/{len(piece_keys)})", bytes=0)
            if key == "session":
                path = self._session_path(sid)
                self._track(sid, "session", f"Visual Coding {sid} · session file",
                            lambda: c.get_session_data(sid, **ALL_UNITS), progress, extra_files=[path])
            elif key.startswith("lfp_"):
                pid = int(key.split("_", 1)[1])
                path = self._lfp_path(sid, pid)

                def fetch(path=path, pid=pid):
                    if path.exists():
                        return
                    try:
                        one_file_call_caching(path, partial(c.fetch_api.get_probe_lfp_data, pid),
                                              c.stream_writer, None, num_tries=c.fetch_tries)
                    except BaseException:
                        path.unlink(missing_ok=True)  # no half-written files in the cache
                        raise

                name = next((p["label"] for p in self.pieces(sid) if p["key"] == key), key)
                self._track(sid, key, f"Visual Coding {sid} · {name}", fetch, progress, extra_files=[path])
            else:
                raise KeyError(f"Unknown piece {key}")

    def open_session(self, session_id):
        sid = int(session_id)
        if not self.registry.is_cached(self.key, sid, "session") and not self._session_path(sid).exists():
            raise NotCached("session", "Download the session file first")
        s = self.cache().get_session_data(sid, **ALL_UNITS)

        channels = build_channels(s.channels, ("ecephys_structure_acronym", "structure_acronym"))
        units = build_units(s.units, channels)
        probes_df = s.probes
        probes = [{"id": int(pid), "name": str(row.get("description", pid))} for pid, row in probes_df.iterrows()]
        lfp_fs = {int(pid): float(row.get("lfp_sampling_rate", 1250.0) or 1250.0) for pid, row in probes_df.iterrows()}
        lfp_paths = {p["id"]: self._lfp_path(sid, p["id"]) for p in probes}

        rs = s.running_speed
        run_t = (col(rs, "start_time").astype(float) + col(rs, "end_time").astype(float)) / 2
        running = (run_t, col(rs, "velocity", "speed").astype(float))

        pupil = None
        try:
            pdf = s.get_pupil_data()
        except Exception:  # noqa: BLE001 - not every session has eye tracking
            pdf = None
        if pdf is not None and len(pdf):
            w = col(pdf, "pupil_width").astype(float)
            h = col(pdf, "pupil_height").astype(float)
            pupil = (pdf.index.to_numpy().astype(float), (w + h) / 2)

        stim = build_stimulus(s.stimulus_presentations)
        spike_times = {int(k): np.asarray(v) for k, v in s.spike_times.items()}
        return AllenSession(
            self.key, sid, f"Visual Coding {sid} · {s.session_type}",
            channels=channels, units=units, spike_times=spike_times, probes=probes,
            running=running, pupil=pupil, stimulus=stim,
            events={"stimulus_onsets": stim.starts.copy()},
            lfp_paths=lfp_paths, lfp_fs=lfp_fs,
        )

