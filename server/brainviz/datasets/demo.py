"""Synthetic demo dataset.

Three probes in a stand-in brain, with spikes, LFP (theta, gamma, sharp-wave
ripples, visual evoked potentials), running speed, pupil and stimuli. It
follows the same interface as the Allen datasets, so the whole page can be
tried offline. Everything is deterministic (seeded by the session id).
"""

from __future__ import annotations

import json
import time
import zlib

import numpy as np

from ..meshes import DEMO_AREAS, DemoMeshes, demo_in_brain, inside_superellipsoid
from .base import Channels, Dataset, NotCached, SessionData, Stimulus, Units

DURATION = 600.0
LFP_FS = 1250.0
N_CH = 96
SPACING = 40.0  # µm between LFP channels, like Allen's LFP (every 4th site)

PROBES = [
    # name, AP, LR (µm, CCF)
    ("probeA", 8600.0, 8400.0),
    ("probeB", 9400.0, 9900.0),
    ("probeC", 8000.0, 7600.0),
]

SESSIONS = {
    "1001": {"label": "Demo · passive viewing", "kind": "vc", "session_type": "flashes + static gratings"},
    "1002": {"label": "Demo · change detection task", "kind": "vb", "session_type": "image change detection"},
}

UNIT_DENSITY = {"CA1": 0.9, "DG": 0.45, "VISp": 0.7, "VISl": 0.7, "LGd": 0.7, "LP": 0.5, "CTX": 0.45, "HPF": 0.15, "TH": 0.35}
BASE_RATE = {"CA1": 1.5, "DG": 0.7, "VISp": 3.0, "VISl": 3.0, "LGd": 6.0, "LP": 4.0, "CTX": 2.5, "HPF": 1.0, "TH": 3.0}
VISUAL_CTX = {"VISp", "VISl", "CTX"}


def _seed(*parts) -> int:
    return zlib.crc32("/".join(str(p) for p in parts).encode())


def classify(points: np.ndarray) -> list:
    out = []
    inb = demo_in_brain(points)
    for p, ok in zip(points, inb):
        if not ok:
            out.append("")
            continue
        name = None
        for acr, (c, r, _col) in DEMO_AREAS.items():
            if inside_superellipsoid(p[None, :], c, r, 2.2)[0]:
                name = acr
                break
        if name is None:
            dv = p[1]
            name = "CTX" if dv < 1600 else ("HPF" if dv < 3100 else "TH")
        out.append(name)
    return out


def _gauss_train(t_grid, times, sigma, weights=None):
    """Sum of unit-height gaussians centred at `times`, evaluated on t_grid."""
    out = np.zeros_like(t_grid)
    if len(times) == 0:
        return out
    w = np.ones(len(times)) if weights is None else weights
    dt = t_grid[1] - t_grid[0]
    half = int(4 * sigma / dt) + 1
    for tc, wi in zip(times, w):
        c = int(round((tc - t_grid[0]) / dt))
        a, b = max(0, c - half), min(len(t_grid), c + half + 1)
        if a < b:
            out[a:b] += wi * np.exp(-0.5 * ((t_grid[a:b] - tc) / sigma) ** 2)
    return out


def _alpha_train(t_grid, onsets, latency, tau, weights=None):
    out = np.zeros_like(t_grid)
    if len(onsets) == 0:
        return out
    w = np.ones(len(onsets)) if weights is None else weights
    dt = t_grid[1] - t_grid[0]
    span = int((latency + 8 * tau) / dt) + 1
    for to, wi in zip(onsets, w):
        a = int(np.ceil((to - t_grid[0]) / dt))
        b = min(len(t_grid), a + span)
        a = max(0, a)
        if a < b:
            s = t_grid[a:b] - to - latency
            s = np.clip(s, 0, None)
            out[a:b] += wi * (s / tau) * np.exp(1 - s / tau)
    return out


class DemoModel:
    def __init__(self, session_id: str):
        self.session_id = str(session_id)
        self.info = SESSIONS[self.session_id]
        self.kind = self.info["kind"]
        sid = int(self.session_id)
        rng = np.random.default_rng(_seed("model", sid))
        self.duration = DURATION

        # --- probes and channels ---------------------------------------
        self.probes = []
        ids, pids, ap, dv, lr, depth = [], [], [], [], [], []
        for i, (name, a, l) in enumerate(PROBES):
            pid = sid * 10 + i
            self.probes.append({"id": pid, "name": name})
            col = np.array([[a, d, l] for d in np.arange(0, 8000, 10.0)])
            top = col[demo_in_brain(col)][0, 1]
            for k in range(N_CH):
                ids.append(sid * 100000 + i * 1000 + (N_CH - 1 - k))
                pids.append(pid)
                ap.append(a)
                lr.append(l)
                dv.append(top - 80 + k * SPACING)
                depth.append(N_CH - 1 - k)
        pts = np.stack([ap, dv, lr], axis=1)
        self.channels = Channels(
            ids=np.asarray(ids, np.int64),
            probe_ids=np.asarray(pids, np.int64),
            ap=np.asarray(ap, float),
            dv=np.asarray(dv, float),
            lr=np.asarray(lr, float),
            areas=classify(pts),
            depth_index=np.asarray(depth, np.int64),
        )

        # --- units -----------------------------------------------------
        uid = sid * 100000
        u_ids, u_ch, u_probe, u_area, u_base, u_phase = [], [], [], [], [], []
        for ci in range(len(self.channels)):
            area = self.channels.areas[ci]
            if not area:
                continue
            for _ in range(rng.poisson(UNIT_DENSITY.get(area, 0.3))):
                u_ids.append(uid)
                uid += 1
                u_ch.append(self.channels.ids[ci])
                u_probe.append(self.channels.probe_ids[ci])
                u_area.append(area)
                u_base.append(BASE_RATE.get(area, 2.0) * rng.lognormal(0, 0.5))
                u_phase.append(rng.uniform(0, 2 * np.pi))
        n = len(u_ids)
        isi = rng.exponential(0.25, n)
        pres = np.clip(1 - rng.exponential(0.06, n), 0, 1)
        amp = rng.exponential(0.05, n)
        self.units = Units(
            ids=np.asarray(u_ids, np.int64),
            channel_ids=np.asarray(u_ch, np.int64),
            probe_ids=np.asarray(u_probe, np.int64),
            areas=u_area,
            isi_violations=isi,
            presence_ratio=pres,
            amplitude_cutoff=amp,
        )
        self._u_base = np.asarray(u_base)
        self._u_phase = np.asarray(u_phase)

        # --- behaviour -------------------------------------------------
        self.run_t = np.arange(0, DURATION, 1 / 60.0)
        speed = np.zeros_like(self.run_t)
        t = 5.0
        while t < DURATION:
            t += rng.exponential(35.0)
            dur, peak = rng.uniform(8, 25), rng.uniform(10, 30)
            rise = 1.5
            s = self.run_t
            prof = np.clip((s - t) / rise, 0, 1) * np.clip((t + dur - s) / rise, 0, 1)
            speed += peak * prof * (1 + 0.15 * np.sin(2 * np.pi * 0.7 * s + rng.uniform(0, 6)))
            t += dur
        speed += np.abs(rng.normal(0, 0.4, len(speed)))
        k = np.exp(-0.5 * (np.arange(-30, 31) / 10) ** 2)
        self.run_v = np.convolve(speed, k / k.sum(), mode="same")

        self.pupil_t = np.arange(0, DURATION, 1 / 30.0)
        walk = np.cumsum(rng.normal(0, 0.15, len(self.pupil_t)))
        walk -= np.convolve(walk, np.ones(900) / 900, mode="same")
        run_on_pupil = np.interp(self.pupil_t, self.run_t, self.run_v)
        k2 = np.exp(-0.5 * (np.arange(-60, 61) / 25) ** 2)
        self.pupil_d = 26 + 0.35 * np.convolve(run_on_pupil, k2 / k2.sum(), mode="same") + walk

        # --- stimulus --------------------------------------------------
        starts, stops, names, change = [], [], [], []
        epochs = []
        licks, rewards = [], []
        if self.kind == "vc":
            epochs = [
                {"start": 0.0, "stop": 90.0, "name": "spontaneous"},
                {"start": 90.0, "stop": 300.0, "name": "flashes"},
                {"start": 300.0, "stop": DURATION, "name": "static_gratings"},
            ]
            s = 90.0
            while s + 0.25 <= 300.0:
                starts.append(s), stops.append(s + 0.25), names.append("flashes"), change.append(False)
                s += 2.0
            s = 300.0
            while s + 0.25 <= DURATION:
                starts.append(s), stops.append(s + 0.25), names.append("static_gratings"), change.append(False)
                s += 0.25 + 0.02
        else:
            epochs = [
                {"start": 0.0, "stop": 60.0, "name": "spontaneous"},
                {"start": 60.0, "stop": 540.0, "name": "change_detection"},
                {"start": 540.0, "stop": DURATION, "name": "spontaneous"},
            ]
            images = [f"im{n:03d}" for n in (0, 36, 44, 47, 61, 78, 83, 111)]
            img = images[0]
            next_change = rng.integers(4, 12)
            s, i = 60.0, 0
            while s + 0.25 <= 540.0:
                is_change = i == next_change
                if is_change:
                    img = rng.choice([x for x in images if x != img])
                    next_change = i + rng.integers(4, 12)
                if is_change or rng.random() > 0.05:  # 5% omitted flashes
                    starts.append(s), stops.append(s + 0.25), names.append(img), change.append(is_change)
                if is_change and rng.random() < 0.8:
                    first_lick = lt = s + rng.uniform(0.25, 0.55)
                    for _ in range(rng.integers(3, 7)):
                        licks.append(lt)
                        lt += rng.uniform(0.13, 0.17)
                    if 0.15 <= first_lick - s <= 0.75:  # hit: reward on first lick
                        rewards.append(first_lick)
                s += 0.75
                i += 1
            n_false = rng.poisson(0.02 * DURATION)
            licks.extend(rng.uniform(0, DURATION, n_false))
        self.stimulus = Stimulus(
            starts=np.asarray(starts),
            stops=np.asarray(stops),
            names=names,
            is_change=np.asarray(change, bool),
            epochs=epochs,
        )
        self.events = {"stimulus_onsets": self.stimulus.starts.copy()}
        if self.kind == "vb":
            self.events["licks"] = np.sort(np.asarray(licks))
            self.events["rewards"] = np.sort(np.asarray(rewards))
            self.events["image_changes"] = self.stimulus.starts[self.stimulus.is_change]

        # --- sharp-wave ripples (only when still) -----------------------
        cand = np.sort(rng.uniform(0, DURATION, int(0.5 * DURATION)))
        still = np.interp(cand, self.run_t, self.run_v) < 2.0
        cand = cand[still]
        keep = np.concatenate([[True], np.diff(cand) > 0.25]) if len(cand) else np.array([], bool)
        self.ripples = cand[keep]
        self.ripple_amp = rng.uniform(0.6, 1.4, len(self.ripples))
        self.ripple_phase = rng.uniform(0, 2 * np.pi, len(self.ripples))

        self._lfp_weights = {}

    # ---------------------------------------------------------------------
    def _theta(self, t):
        run = np.interp(t, self.run_t, self.run_v)
        amp = 0.3 + 0.7 * np.clip(run / 15.0, 0, 1)
        phase = 2 * np.pi * 7.8 * t + 0.6 * np.sin(2 * np.pi * 0.05 * t)
        return amp, phase

    def generate_spikes(self) -> dict:
        dt = 0.001
        t = np.arange(0, DURATION, dt)
        theta_amp, theta_phase = self._theta(t)
        ripple_env = _gauss_train(t, self.ripples, 0.012, self.ripple_amp)
        onsets = self.stimulus.starts
        w = np.where(self.stimulus.is_change, 2.0, 1.0)
        ev_lgn = _alpha_train(t, onsets, 0.025, 0.02, w)
        ev_ctx = _alpha_train(t, onsets, 0.045, 0.03, w)
        ev_lp = _alpha_train(t, onsets, 0.06, 0.05, w)
        run = np.interp(t, self.run_t, self.run_v)
        rng = np.random.default_rng(_seed("spikes", self.session_id))
        spikes = {}
        for i, uid in enumerate(self.units.ids):
            area = self.units.areas[i]
            base = self._u_base[i]
            ph = self._u_phase[i]
            if area == "CA1":
                rate = base * (1 + 0.7 * theta_amp * np.cos(theta_phase + ph)) + 40 * ripple_env
            elif area == "DG":
                rate = base * (1 + 0.5 * theta_amp * np.cos(theta_phase + ph)) + 10 * ripple_env
            elif area == "HPF":
                rate = base * (1 + 0.4 * theta_amp * np.cos(theta_phase + ph))
            elif area in VISUAL_CTX:
                rate = base * (1 + 5 * ev_ctx) * (1 + 0.02 * run)
            elif area == "LGd":
                rate = base * (1 + 7 * ev_lgn)
            else:
                rate = base * (1 + 2 * ev_lp)
            hit = np.flatnonzero(rng.random(len(t)) < np.clip(rate, 0, None) * dt)
            spikes[int(uid)] = np.sort(t[hit] + rng.uniform(0, dt, len(hit)))
        return spikes

    # ---------------------------------------------------------------------
    def _weights(self, probe_index: int):
        if probe_index in self._lfp_weights:
            return self._lfp_weights[probe_index]
        pid = self.probes[probe_index]["id"]
        sel = np.flatnonzero(self.channels.probe_ids == pid)
        dv = self.channels.dv[sel]
        areas = [self.channels.areas[i] for i in sel]
        ca1 = dv[[a == "CA1" for a in areas]]
        w = {k: np.zeros(len(sel)) for k in ("theta", "gamma", "ripple", "sw", "ev_ctx", "ev_thal")}
        if len(ca1):
            pyr = ca1.min() + 0.3 * (ca1.max() - ca1.min())
            w["ripple"] = np.exp(-0.5 * ((dv - pyr) / 45.0) ** 2)
            w["sw"] = np.exp(-0.5 * ((dv - (pyr + 150)) / 90.0) ** 2) - 0.4 * np.exp(-0.5 * ((dv - (pyr - 80)) / 60.0) ** 2)
        else:
            pyr = None
        for j, a in enumerate(areas):
            if not a:
                continue
            if a in ("CA1", "DG", "HPF"):
                w["theta"][j] = 1.0 if (pyr is None or dv[j] < pyr + 100) else -0.7
                w["gamma"][j] = 0.5
            else:
                w["theta"][j] = 0.15
                w["gamma"][j] = 0.35 if a in VISUAL_CTX else 0.2
            if a in VISUAL_CTX:
                w["ev_ctx"][j] = 0.6 + 0.4 * np.sin(j / 6.0)
            elif a == "LGd":
                w["ev_thal"][j] = 1.0
            elif a in ("LP", "TH"):
                w["ev_thal"][j] = 0.5
            else:
                w["ev_ctx"][j] = 0.05
        inb = np.asarray([bool(a) for a in areas], float)
        d = np.arange(len(sel))
        w["noise"] = np.stack([np.cos(np.pi * k * d / len(sel) + k) for k in (1, 2, 4)]) * (0.3 + 0.7 * inb)
        w["inb"] = 0.2 + 0.8 * inb
        self._lfp_weights[probe_index] = (sel, w)
        return sel, w

    def _pink_chunk(self, probe_index: int, chunk: int, n_ch: int):
        rng = np.random.default_rng(_seed("lfp", self.session_id, probe_index, chunk))
        n = int(LFP_FS)
        white = rng.normal(0, 1, (3, n))
        f = np.fft.rfftfreq(n, 1 / LFP_FS)
        scale = 1 / np.sqrt(np.maximum(f, 1.0))
        latent = np.fft.irfft(np.fft.rfft(white, axis=-1) * scale, n=n, axis=-1)
        latent /= latent.std(axis=-1, keepdims=True) + 1e-12
        indep = rng.normal(0, 1, (n_ch, n))
        return latent, indep

    def lfp(self, probe_index: int, t0: float, t1: float):
        sel, w = self._weights(probe_index)
        i0 = max(0, int(np.floor(t0 * LFP_FS)))
        i1 = min(int(DURATION * LFP_FS), int(np.ceil(t1 * LFP_FS)))
        if i1 <= i0:
            return np.zeros(0), np.zeros((len(sel), 0), np.float32), sel
        t = np.arange(i0, i1) / LFP_FS
        theta_amp, theta_phase = self._theta(t)
        theta = theta_amp * np.sin(theta_phase)
        gamma = np.sin(2 * np.pi * 42 * t + 3 * np.sin(0.3 * t)) * (0.6 + 0.4 * np.cos(theta_phase))
        near = (self.ripples > t[0] - 0.2) & (self.ripples < t[-1] + 0.2)
        rip = np.zeros_like(t)
        sw = np.zeros_like(t)
        for r, a, ph in zip(self.ripples[near], self.ripple_amp[near], self.ripple_phase[near]):
            env = np.exp(-0.5 * ((t - r) / 0.012) ** 2)
            rip += a * env * np.sin(2 * np.pi * 185 * (t - r) + ph)
            sw -= a * np.exp(-0.5 * ((t - r) / 0.03) ** 2)
        on = self.stimulus.starts
        nearo = (on > t[0] - 0.6) & (on < t[-1])
        wch = np.where(self.stimulus.is_change[nearo], 1.8, 1.0)

        def evoked(lat):
            out = np.zeros_like(t)
            for o, ww in zip(on[nearo], wch):
                tau = t - o - lat
                out += ww * (-np.exp(-0.5 * ((tau - 0.0) / 0.012) ** 2) + 0.55 * np.exp(-0.5 * ((tau - 0.06) / 0.03) ** 2))
            return out

        ev_ctx, ev_thal = evoked(0.05), evoked(0.03)

        c0, c1 = i0 // int(LFP_FS), (i1 - 1) // int(LFP_FS)
        lat_parts, ind_parts = [], []
        for c in range(c0, c1 + 1):
            lat, ind = self._pink_chunk(probe_index, c, len(sel))
            lat_parts.append(lat)
            ind_parts.append(ind)
        lat = np.concatenate(lat_parts, axis=-1)[:, i0 - c0 * int(LFP_FS) : i1 - c0 * int(LFP_FS)]
        ind = np.concatenate(ind_parts, axis=-1)[:, i0 - c0 * int(LFP_FS) : i1 - c0 * int(LFP_FS)]

        uv = 1e-6
        data = (
            90 * uv * np.outer(w["theta"], theta)
            + 15 * uv * np.outer(w["gamma"], gamma)
            + 110 * uv * np.outer(w["ripple"], rip)
            + 260 * uv * np.outer(w["sw"], sw)
            + 180 * uv * np.outer(w["ev_ctx"], ev_ctx)
            + 160 * uv * np.outer(w["ev_thal"], ev_thal)
            + 28 * uv * (w["noise"].T @ lat) * w["inb"][:, None]
            + 6 * uv * ind
        )
        return t, data.astype(np.float32), sel


class DemoSession(SessionData):
    def __init__(self, model: DemoModel, spikes: dict, registry):
        self.model = model
        self.registry = registry
        self.dataset = "demo"
        self.session_id = model.session_id
        self.label = model.info["label"]
        self.duration = model.duration
        self.probes = model.probes
        self.channels = model.channels
        self.units = model.units
        self.spike_times = spikes
        self.stimulus = model.stimulus
        self.events = model.events
        self.lfp_fs = {p["id"]: LFP_FS for p in model.probes}

    def lfp_available(self, probe_id):
        return self.registry.is_cached("demo", self.session_id, f"lfp_{probe_id}")

    def lfp_channel_ids(self, probe_id):
        if not self.lfp_available(probe_id):
            return None
        return self.channels.ids[self.channels.probe_ids == probe_id]

    def lfp(self, probe_id, t0, t1, channel_ids=None):
        if not self.lfp_available(probe_id):
            name = next(p["name"] for p in self.probes if p["id"] == probe_id)
            raise NotCached(f"lfp_{probe_id}", f"LFP for {name} is not downloaded")
        idx = next(i for i, p in enumerate(self.probes) if p["id"] == probe_id)
        t, data, sel = self.model.lfp(idx, t0, t1)
        ids = self.channels.ids[sel]
        if channel_ids is not None:
            want = np.isin(ids, np.asarray(channel_ids))
            data, ids = data[want], ids[want]
        return t, data, ids

    def running(self):
        return self.model.run_t, self.model.run_v

    def pupil(self):
        return self.model.pupil_t, self.model.pupil_d


class DemoDataset(Dataset):
    key = "demo"
    label = "Demo"
    description = "Synthetic sessions that work offline: try every feature without downloading Allen data."

    def __init__(self, registry):
        super().__init__(registry)
        self._models: dict[str, DemoModel] = {}
        self._meshes = DemoMeshes()

    def model(self, session_id) -> DemoModel:
        sid = str(session_id)
        if sid not in SESSIONS:
            raise KeyError(f"Unknown demo session {sid}")
        if sid not in self._models:
            self._models[sid] = DemoModel(sid)
        return self._models[sid]

    def list_sessions(self):
        out = []
        for sid, info in SESSIONS.items():
            m = self.model(sid)
            areas = sorted({a for a in m.channels.areas if a})
            out.append({
                "id": sid,
                "label": info["label"],
                "session_type": info["session_type"],
                "genotype": "synthetic",
                "areas": areas,
                "n_probes": len(m.probes),
                "n_units": int(len(m.units)),
                "duration": m.duration,
                "cached": self.registry.is_cached(self.key, sid, "session"),
            })
        return out

    def pieces(self, session_id):
        m = self.model(session_id)
        sid = str(session_id)
        n_spk = int(len(m.units) * 3.5 * DURATION)
        out = [{
            "key": "session",
            "label": "Spikes, behaviour and stimuli",
            "kind": "session",
            "est_bytes": n_spk * 12,
            "cached": self.registry.is_cached(self.key, sid, "session"),
        }]
        for p in m.probes:
            out.append({
                "key": f"lfp_{p['id']}",
                "label": f"LFP · {p['name']}",
                "kind": "lfp",
                "probe_id": p["id"],
                "est_bytes": 400,
                "note": "generated on the fly in the demo",
                "cached": self.registry.is_cached(self.key, sid, f"lfp_{p['id']}"),
            })
        return out

    def download(self, session_id, piece_keys, progress):
        m = self.model(session_id)
        sid = str(session_id)
        folder = self.dataset_dir() / f"session_{sid}"
        folder.mkdir(parents=True, exist_ok=True)
        for n, key in enumerate(piece_keys):
            progress(step=f"{key} ({n + 1}/{len(piece_keys)})")
            if key == "session":
                spikes = m.generate_spikes()
                ids = np.asarray(list(spikes.keys()), np.int64)
                counts = np.asarray([len(spikes[i]) for i in ids], np.int64)
                times = np.concatenate([spikes[i] for i in ids]) if len(ids) else np.zeros(0)
                path = folder / "session.npz"
                np.savez_compressed(path, unit_ids=ids, counts=counts, times=times)
                self.registry.add(self.key, sid, "session", f"{m.info['label']} · spikes, behaviour, stimuli",
                                  [str(path.relative_to(self.registry.root))])
            elif key.startswith("lfp_"):
                time.sleep(0.3)  # pretend to download
                pid = int(key.split("_", 1)[1])
                name = next(p["name"] for p in m.probes if p["id"] == pid)
                path = folder / f"{key}.json"
                path.write_text(json.dumps({"probe_id": pid, "note": "demo LFP is generated on the fly"}))
                self.registry.add(self.key, sid, key, f"{m.info['label']} · LFP {name}",
                                  [str(path.relative_to(self.registry.root))])
            else:
                raise KeyError(f"Unknown piece {key}")
            progress(bytes=sum(p.stat().st_size for p in folder.glob("*")))

    def open_session(self, session_id):
        sid = str(session_id)
        files = self.registry.files(self.key, sid, "session")
        if not files or not files[0].exists():
            raise NotCached("session", "Download the session first")
        d = np.load(files[0])
        spikes, off = {}, 0
        for uid, c in zip(d["unit_ids"], d["counts"]):
            spikes[int(uid)] = d["times"][off : off + c]
            off += c
        return DemoSession(self.model(sid), spikes, self.registry)

    def mesh_provider(self):
        return self._meshes
