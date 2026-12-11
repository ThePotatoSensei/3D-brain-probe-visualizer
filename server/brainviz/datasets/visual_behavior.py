"""Allen Visual Behavior - Neuropixels (VisualBehaviorNeuropixelsProjectCache, S3)."""

from __future__ import annotations

from pathlib import Path

import numpy as np

from .allen_common import AllenDataset, AllenSession, build_channels, build_stimulus, build_units, col, row_ids
from .base import NotCached


class VisualBehaviorDataset(AllenDataset):
    key = "visual_behavior"
    label = "Visual Behavior"
    description = "Allen Visual Behavior - Neuropixels: mice doing an image change detection task (licks, rewards)."

    def cache(self):
        self.require()
        with self._lock:
            if self._cache is None:
                from allensdk.brain_observatory.behavior.behavior_project_cache import (
                    VisualBehaviorNeuropixelsProjectCache,
                )

                self._cache = VisualBehaviorNeuropixelsProjectCache.from_s3_cache(cache_dir=self.dataset_dir())
            return self._cache

    # -- file ids -> paths ---------------------------------------------------
    def _cloud(self):
        return self.cache().fetch_api.cache

    def _fid_col(self):
        return self._cloud().file_id_column

    def _session_file_id(self, sid):
        table = self.cache().get_ecephys_session_table(filter_abnormalities=False)
        if self._fid_col() not in table.columns:
            table = self.cache().fetch_api._ecephys_session_table  # older AllenSDK
        return str(int(table.loc[int(sid), self._fid_col()]))

    def _probe_rows(self, sid):
        pt = self.cache().get_probe_table()
        return pt[pt["ecephys_session_id"] == int(sid)]

    def _local_path(self, file_id) -> Path:
        return Path(self._cloud().data_path(file_id)["local_path"])

    def _lfp_paths(self, sid) -> dict:
        out = {}
        fid = self._fid_col()
        for pid, row in self._probe_rows(sid).iterrows():
            if fid in row and row[fid] == row[fid] and bool(row.get("has_lfp_data", True)):
                out[int(pid)] = self._local_path(str(int(row[fid])))
        return out

    # -- dataset interface -------------------------------------------------------
    def list_sessions(self):
        table = self.cache().get_ecephys_session_table()
        out = []
        for sid, row in table.iterrows():
            areas = row.get("structure_acronyms", [])
            if isinstance(areas, str):
                areas = [a.strip(" '\"") for a in areas.strip("[]").split(",")]
            areas = [a for a in (areas if isinstance(areas, (list, tuple, np.ndarray)) else []) if isinstance(a, str) and a]
            label_bits = [str(sid), str(row.get("session_type", "") or "")]
            if row.get("experience_level", None) == row.get("experience_level", None) and row.get("experience_level"):
                label_bits.append(str(row.get("experience_level")))
            out.append({
                "id": str(sid),
                "label": " · ".join(b for b in label_bits if b),
                "session_type": row.get("session_type", ""),
                "genotype": row.get("genotype", ""),
                "image_set": row.get("image_set", ""),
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
            "label": "Spikes, behaviour, eye tracking and stimuli (session file)",
            "kind": "session",
            "est_bytes": None,
            "cached": self.registry.is_cached(self.key, sid, "session"),
        }]
        for pid, row in self._probe_rows(sid).iterrows():
            if not bool(row.get("has_lfp_data", True)):
                continue
            out.append({
                "key": f"lfp_{pid}",
                "label": f"LFP · {row.get('name', pid)}",
                "kind": "lfp",
                "probe_id": int(pid),
                "est_bytes": None,
                "cached": self.registry.is_cached(self.key, sid, f"lfp_{pid}"),
            })
        return out

    def download(self, session_id, piece_keys, progress):
        sid = int(session_id)
        cloud = self._cloud()
        for n, key in enumerate(piece_keys):
            progress(step=f"{key} ({n + 1}/{len(piece_keys)})", bytes=0)
            if key == "session":
                fid = self._session_file_id(sid)
                path = self._local_path(fid)
                self._track(sid, "session", f"Visual Behavior {sid} · session file",
                            lambda fid=fid: cloud.download_data(fid), progress, extra_files=[path])
            elif key.startswith("lfp_"):
                pid = int(key.split("_", 1)[1])
                row = self._probe_rows(sid).loc[pid]
                fid = str(int(row[self._fid_col()]))
                path = self._local_path(fid)
                self._track(sid, key, f"Visual Behavior {sid} · LFP {row.get('name', pid)}",
                            lambda fid=fid: cloud.download_data(fid), progress, extra_files=[path])
            else:
                raise KeyError(f"Unknown piece {key}")

    def open_session(self, session_id):
        sid = int(session_id)
        path = self._local_path(self._session_file_id(sid))
        if not path.exists():
            raise NotCached("session", "Download the session file first")
        s = self.cache().get_ecephys_session(ecephys_session_id=sid)

        channels = build_channels(s.get_channels(filter_by_validity=False), ("structure_acronym", "ecephys_structure_acronym"))
        units = build_units(s.get_units(), channels)
        pdf = s.probes
        pids = row_ids(pdf, "ecephys_probe_id", "probe_id", "id")
        probes = [{"id": int(pid), "name": str(row.get("name", pid))} for pid, (_, row) in zip(pids, pdf.iterrows())]
        lfp_fs = {int(pid): float(row.get("lfp_sampling_rate", 1250.0) or 1250.0) for pid, (_, row) in zip(pids, pdf.iterrows())}

        rs = s.running_speed
        running = (col(rs, "timestamps").astype(float), col(rs, "speed").astype(float))

        pupil = None
        et = getattr(s, "eye_tracking", None)
        if et is not None and len(et):
            w = col(et, "pupil_width").astype(float)
            h = col(et, "pupil_height").astype(float)
            d = (w + h) / 2
            if not np.isfinite(d).any():
                d = 2 * np.sqrt(np.clip(col(et, "pupil_area").astype(float), 0, None) / np.pi)
            blink = col(et, "likely_blink", default=False).astype(bool)
            d = np.where(blink, np.nan, d)
            pupil = (col(et, "timestamps").astype(float), d)

        stim = build_stimulus(s.stimulus_presentations, name_cols=("image_name", "stimulus_name"))
        events = {"stimulus_onsets": stim.starts.copy(), "image_changes": stim.starts[stim.is_change]}
        for name in ("licks", "rewards"):
            df = getattr(s, name, None)
            if df is not None and len(df):
                events[name] = np.sort(col(df, "timestamps").astype(float))

        spike_times = {int(k): np.asarray(v) for k, v in s.spike_times.items()}
        return AllenSession(
            self.key, sid, f"Visual Behavior {sid}",
            channels=channels, units=units, spike_times=spike_times, probes=probes,
            running=running, pupil=pupil, stimulus=stim, events=events,
            lfp_paths=self._lfp_paths(sid), lfp_fs=lfp_fs,
        )
