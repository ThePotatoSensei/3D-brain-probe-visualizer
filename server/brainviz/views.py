"""Turns an opened session into what the page draws: metadata, traces,
activity matrices for the 3D glow, and the whole-session overview."""

from __future__ import annotations

import numpy as np

from .datasets.base import NotCached, SessionData
from .encode import clean, enc
from .signal import (band_range, bandpass, bin_spikes, detect_ripples, envelope, gaussian_smooth, mean_bins,
                     minmax_decimate, ripple_baseline, spectrogram)


class SessionView:
    def __init__(self, s: SessionData):
        self.s = s
        u = s.units
        self._good = u.good_mask()
        self._spikes = [np.sort(np.asarray(s.spike_times.get(int(uid), np.zeros(0)))) for uid in u.ids]
        ch = s.channels
        self._ch_pos = {int(c): i for i, c in enumerate(ch.ids)}
        # unit position = its peak channel position
        idx = np.asarray([self._ch_pos.get(int(c), -1) for c in u.channel_ids])
        self._unit_ch_index = idx
        self._probe_of_channel = {int(c): int(p) for c, p in zip(ch.ids, ch.probe_ids)}
        self._glow_weights = {}

    def _weights(self, spread_um: float):
        """Per probe: (channel indices, unit indices, weight matrix) for the spike glow."""
        key = round(float(spread_um), 1)
        if key in self._glow_weights:
            return self._glow_weights[key]
        s, ch = self.s, self.s.channels
        pos = np.stack([ch.ap, ch.dv, ch.lr], axis=1)
        has_pos = np.isfinite(pos).all(axis=1)
        blocks = []
        for p in s.probes:
            ci = np.flatnonzero(ch.probe_ids == p["id"])
            ui = np.flatnonzero((s.units.probe_ids == p["id"]) & (self._unit_ch_index >= 0))
            if len(ci) == 0 or len(ui) == 0:
                continue
            uch = self._unit_ch_index[ui]
            if has_pos[ci].all() and has_pos[uch].all():
                d2 = ((pos[ci][:, None, :] - pos[uch][None, :, :]) ** 2).sum(axis=-1)
            else:  # coordinates missing: use distance along the probe (~20 µm per site)
                d2 = ((ch.depth_index[ci][:, None] - ch.depth_index[uch][None, :]) * 20.0) ** 2
            blocks.append((ci, ui, np.exp(-0.5 * d2 / spread_um**2).astype(np.float32)))
        self._glow_weights[key] = blocks
        return blocks

    # ------------------------------------------------------------------ meta
    def meta(self) -> dict:
        s, ch, u = self.s, self.s.channels, self.s.units
        lfp = {p["id"]: s.lfp_available(p["id"]) for p in s.probes}
        lfp_ch = {}
        for p in s.probes:
            try:
                ids = s.lfp_channel_ids(p["id"]) if lfp[p["id"]] else None
            except Exception:  # noqa: BLE001 - a broken file should not block the session
                ids = None
            lfp_ch[p["id"]] = None if ids is None else [int(x) for x in ids]
        areas = {}
        for a in ch.areas:
            if a:
                areas[a] = areas.get(a, 0) + 1
        unit_areas = {}
        for a, g in zip(u.areas, self._good):
            if a:
                d = unit_areas.setdefault(a, {"all": 0, "good": 0})
                d["all"] += 1
                d["good"] += int(g)
        rates = np.asarray([len(st) / max(s.duration, 1e-9) for st in self._spikes])
        return clean({
            "dataset": s.dataset,
            "session_id": s.session_id,
            "label": s.label,
            "duration": s.duration,
            "probes": [{**p, "lfp": lfp[p["id"]], "lfp_fs": s.lfp_fs.get(p["id"]), "lfp_channels": lfp_ch[p["id"]]}
                       for p in s.probes],
            "channels": {
                "ids": ch.ids.tolist(),
                "probe_ids": ch.probe_ids.tolist(),
                "ap": [None if not np.isfinite(v) else float(v) for v in ch.ap],
                "dv": [None if not np.isfinite(v) else float(v) for v in ch.dv],
                "lr": [None if not np.isfinite(v) else float(v) for v in ch.lr],
                "areas": ch.areas,
                "depth_index": ch.depth_index.tolist(),
            },
            "units": {
                "ids": u.ids.tolist(),
                "channel_ids": u.channel_ids.tolist(),
                "probe_ids": u.probe_ids.tolist(),
                "areas": u.areas,
                "good": self._good.tolist(),
                "mean_rate": np.round(rates, 3).tolist(),
                "isi_violations": [clean(v) for v in u.isi_violations],
                "presence_ratio": [clean(v) for v in u.presence_ratio],
                "amplitude_cutoff": [clean(v) for v in u.amplitude_cutoff],
            },
            "areas": areas,
            "unit_areas": unit_areas,
            "has_pupil": s.pupil() is not None,
            "pupil_range": self._pupil_range(),
            "running_range": self._running_range(),
            "events": {k: int(len(v)) for k, v in s.events.items()},
            "epochs": s.stimulus.epochs,
        })

    # -------------------------------------------------------------- overview
    def overview(self, n_points: int = 2000) -> dict:
        s = self.s
        D = s.duration
        edges = np.linspace(0, D, n_points + 1)
        rt, rv = s.running()
        run = mean_bins(np.asarray(rt), np.asarray(rv, float)[None, :], edges)[0]
        good = [st for st, g in zip(self._spikes, self._good) if g] or self._spikes
        dt = D / n_points
        _, counts = bin_spikes(good, 0, D, dt)
        pop = counts.sum(axis=0) / max(len(good), 1) / dt
        out = {
            "duration": D,
            "t": enc((edges[:-1] + edges[1:]) / 2),
            "running": enc(run),
            "pop_rate": enc(pop[:n_points]),
            "epochs": s.stimulus.epochs,
            "events": {k: enc(v, "f64") for k, v in s.events.items() if len(v) < 300000},
        }
        return clean(out)

    # ---------------------------------------------------------------- traces
    def _ripple_baseline(self, pid, cid, near, fs):
        """Ripple-band baseline from 60 s of this channel around the first look (files are local)."""
        cache = self.__dict__.setdefault("_rip_base", {})
        if cid not in cache:
            try:
                t, data, ids = self.s.lfp(pid, max(0.0, near - 30), min(self.s.duration, near + 30), [cid])
                row = list(ids).index(cid) if cid in list(ids) else 0
                cache[cid] = ripple_baseline(data[row], fs) if len(t) > fs else None
            except Exception:  # noqa: BLE001 - no baseline means no ripples, not an error
                cache[cid] = None
        return cache[cid]

    def _speed_at(self):
        """Running speed at a time (nearest later sample), for the ripple detector; None without running data."""
        if not hasattr(self, "_speed_fn"):
            rt, rv = self.s.running()
            rt, rv = np.asarray(rt), np.asarray(rv, float)
            self._speed_fn = (lambda x: rv[min(len(rv) - 1, np.searchsorted(rt, x))]) if len(rt) else None
        return self._speed_fn

    def _running_range(self):
        _, v = self.s.running()
        v = np.asarray(v, float)
        v = v[np.isfinite(v)]
        if not len(v):
            return None
        return [float(min(0.0, np.percentile(v, 0.5))), float(max(1.0, np.percentile(v, 99.9)))]

    def _pupil_range(self):
        pu = self.s.pupil()
        if pu is None:
            return None
        d = np.asarray(pu[1], float)
        d = d[np.isfinite(d)]
        return [float(np.percentile(d, 2)), float(np.percentile(d, 98))] if len(d) else None

    def units_near(self, channel_id: int, radius: int = 2, good_only: bool = True) -> list[int]:
        """Units whose peak site is within `radius` sites of the channel, on the same probe."""
        ch = self.s.channels
        i = self._ch_pos.get(int(channel_id))
        if i is None:
            return []
        out = []
        for k, c in enumerate(self._unit_ch_index):
            if c < 0 or ch.probe_ids[c] != ch.probe_ids[i] or (good_only and not self._good[k]):
                continue
            if abs(int(ch.depth_index[c]) - int(ch.depth_index[i])) <= radius:
                out.append(k)
        return out

    def traces(self, t0, t1, lfp_channels=(), areas=(), band="none", width=1200, good_only=True,
               pop_bin=0.005, pop_sigma=0.01, spike_channels=(), spike_radius=2, spectro=(), run_max=5.0) -> dict:
        s = self.s
        t0, t1 = max(0.0, float(t0)), min(float(t1), s.duration)
        out = {"t0": t0, "t1": t1, "lfp": [], "pop": [], "missing": []}
        br = band_range(band)

        # LFP: group channels by probe so each file is read once
        by_probe = {}
        for c in lfp_channels:
            pid = self._probe_of_channel.get(int(c))
            if pid is not None:
                by_probe.setdefault(pid, []).append(int(c))
        spectro = {int(c) for c in spectro}
        out["spectro"] = []
        pad = 0.5 if (br or spectro) else 0.0
        for pid, chans in by_probe.items():
            try:
                t, data, ids = s.lfp(pid, t0 - pad, t1 + pad, chans)
            except NotCached as e:
                out["missing"].append({"piece": e.piece, "message": str(e), "channels": chans})
                continue
            if len(t) == 0:
                continue
            fs = s.lfp_fs.get(pid) or 1.0 / np.median(np.diff(t))
            for i, cid in enumerate(ids):
                if int(cid) in spectro:
                    tc, f, db = spectrogram(t, data[i], fs, t0, t1, cols=min(400, max(50, int(width) // 3)))
                    stats = self._ripple_baseline(pid, int(cid), (t0 + t1) / 2, fs)
                    rip, rej = detect_ripples(t, data[i], fs, stats, self._speed_at(), run_max)
                    out["spectro"].append({"channel_id": int(cid), "t": enc(tc, "f64"), "f": enc(f), "db": enc(db.ravel()),
                                           "ripples": [r for r in rip if t0 <= r["peak"] <= t1], "rejected": rej,
                                           "baseline_s": round(stats["seconds"]) if stats else None})
            if br:
                data = bandpass(data, fs, *br)
            keep = (t >= t0) & (t <= t1)
            t, data = t[keep], data[:, keep]
            td, yd = minmax_decimate(t, data, max(100, int(width)))
            for i, cid in enumerate(ids):
                out["lfp"].append({"channel_id": int(cid), "probe_id": int(pid), "t": enc(td, "f64"), "y": enc(yd[i] * 1e3)})  # mV

        # population firing rate per area (spikes/s per unit)
        if areas:
            n_pad = int(np.ceil(4 * pop_sigma / pop_bin))
            a0, a1 = t0 - n_pad * pop_bin, t1 + n_pad * pop_bin
            for area in areas:
                sel = [i for i, a in enumerate(s.units.areas) if a == area and (self._good[i] or not good_only)]
                if not sel:
                    continue
                edges, counts = bin_spikes([self._spikes[i] for i in sel], a0, a1, pop_bin)
                rate = counts.sum(axis=0) / len(sel) / pop_bin
                rate = gaussian_smooth(rate[None, :], pop_sigma / pop_bin)[0]
                tc = (edges[:-1] + edges[1:]) / 2
                keep = (tc >= t0) & (tc <= t1)
                out["pop"].append({"area": area, "n_units": len(sel), "t": enc(tc[keep], "f64"), "y": enc(rate[keep])})

        # spikes of the neurons on each requested channel
        out["channel_spikes"] = []
        for c in spike_channels:
            ks = self.units_near(c, spike_radius, good_only)
            parts = [st[(st >= t0) & (st < t1)] for st in (self._spikes[k] for k in ks)]
            offsets = np.concatenate([[0], np.cumsum([len(x) for x in parts])]).astype(np.uint32)
            times = np.concatenate(parts) if parts else np.zeros(0)
            out["channel_spikes"].append({
                "channel_id": int(c), "unit_ids": [int(s.units.ids[k]) for k in ks],
                "offsets": offsets.tolist(), "times": enc(times, "f64"), "loading": False,
            })

        rt, rv = s.running()
        rt, rv = np.asarray(rt), np.asarray(rv, float)
        m = (rt >= t0 - 0.1) & (rt <= t1 + 0.1)
        out["running"] = {"t": enc(rt[m], "f64"), "y": enc(rv[m])}
        p = s.pupil()
        if p is not None:
            pt, pv = np.asarray(p[0]), np.asarray(p[1], float)
            m = (pt >= t0 - 0.1) & (pt <= t1 + 0.1)
            out["pupil"] = {"t": enc(pt[m], "f64"), "y": enc(pv[m])}
        st = s.stimulus
        m = (st.stops >= t0) & (st.starts <= t1)
        idx = np.flatnonzero(m)
        out["stimulus"] = {
            "starts": enc(st.starts[idx], "f64"),
            "stops": enc(st.stops[idx], "f64"),
            "names": [st.names[i] for i in idx],
            "is_change": st.is_change[idx].astype(bool).tolist(),
        }
        out["events"] = {k: enc(v[(v >= t0) & (v <= t1)], "f64") for k, v in s.events.items() if k != "stimulus_onsets"}
        return clean(out)

    # -------------------------------------------------------------- activity
    def activity(self, t0, t1, bin_s=0.02, mode="spikes", band="ripple", good_only=True, spread_um=60.0) -> dict:
        """Matrix [channels, bins] (and [units, bins]) that drives the 3D glow."""
        s = self.s
        t0, t1 = max(0.0, float(t0)), min(float(t1), s.duration)
        bin_s = float(np.clip(bin_s, 0.005, 1.0))
        n_bins = max(1, int(np.ceil((t1 - t0) / bin_s)))
        t1 = t0 + n_bins * bin_s
        ch = s.channels
        out = {"t0": t0, "t1": t1, "bin": bin_s, "mode": mode, "missing": []}

        # unit rates (always: units mode in 3D uses them)
        sigma_bins = 1.0
        pad = 3
        edges, counts = bin_spikes(self._spikes, t0 - pad * bin_s, t1 + pad * bin_s, bin_s)
        rates = gaussian_smooth(counts / bin_s, sigma_bins)[:, pad : pad + n_bins]
        unit_mask = self._good if good_only else np.ones(len(self._good), bool)
        out["unit_rates"] = enc(np.where(unit_mask[:, None], rates, np.nan))

        if mode == "spikes":
            # channel value = rates of nearby units, weighted by distance along/near the probe
            vals = np.zeros((len(ch), n_bins), np.float32)
            masked = np.where(unit_mask[:, None], rates, 0.0).astype(np.float32)
            for ci, ui, w in self._weights(spread_um):
                vals[ci] = w @ masked[ui]
            out["channel_values"] = enc(vals)
            out["units_label"] = "spikes/s"
        else:
            br = band_range(band) or (150.0, 250.0)
            vals = np.full((len(ch), n_bins), np.nan, np.float32)
            edges = t0 + bin_s * np.arange(n_bins + 1)
            for p in s.probes:
                pid = p["id"]
                try:
                    t, data, ids = s.lfp(pid, t0 - 0.5, t1 + 0.5)
                except NotCached as e:
                    out["missing"].append({"piece": e.piece, "message": str(e)})
                    continue
                if len(t) < 8:
                    continue
                fs = s.lfp_fs.get(pid) or 1.0 / np.median(np.diff(t))
                env = envelope(bandpass(data, fs, *br))
                binned = mean_bins(t, env, edges)
                for j, cid in enumerate(ids):
                    i = self._ch_pos.get(int(cid))
                    if i is not None:
                        vals[i] = binned[j] * 1e6  # µV
            out["channel_values"] = enc(vals)
            out["units_label"] = "µV"
        return clean(out)
