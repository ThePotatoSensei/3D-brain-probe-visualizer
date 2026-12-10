"""Common interfaces for datasets and opened sessions."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import numpy as np


class NotCached(Exception):
    """A piece of data is needed that has not been downloaded yet."""

    def __init__(self, piece: str, message: str):
        super().__init__(message)
        self.piece = piece


class DatasetUnavailable(Exception):
    pass


@dataclass
class Channels:
    ids: np.ndarray  # int64
    probe_ids: np.ndarray  # int64
    ap: np.ndarray  # CCF µm, NaN when unknown
    dv: np.ndarray
    lr: np.ndarray
    areas: list  # str ('' when unknown)
    depth_index: np.ndarray  # position along the probe, 0 = tip

    def __len__(self):
        return len(self.ids)


@dataclass
class Units:
    ids: np.ndarray
    channel_ids: np.ndarray  # peak channel
    probe_ids: np.ndarray
    areas: list
    isi_violations: np.ndarray
    presence_ratio: np.ndarray
    amplitude_cutoff: np.ndarray

    def good_mask(self, isi_max=0.5, presence_min=0.9, amp_max=0.1) -> np.ndarray:
        """Allen's default quality thresholds. NaN metrics count as passing."""
        with np.errstate(invalid="ignore"):
            isi = np.where(np.isnan(self.isi_violations), 0, self.isi_violations)
            pres = np.where(np.isnan(self.presence_ratio), 1, self.presence_ratio)
            amp = np.where(np.isnan(self.amplitude_cutoff), 0, self.amplitude_cutoff)
            return (isi < isi_max) & (pres > presence_min) & (amp < amp_max)

    def __len__(self):
        return len(self.ids)


@dataclass
class Stimulus:
    """Stimulus presentations (ON intervals) and named epochs."""

    starts: np.ndarray
    stops: np.ndarray
    names: list
    is_change: np.ndarray  # bool, image changes in change detection
    epochs: list = field(default_factory=list)  # [{start, stop, name}]


class SessionData:
    """What every opened session provides. Subclasses fill the attributes."""

    dataset: str
    session_id: str
    label: str
    duration: float
    probes: list  # [{"id": int, "name": str}]
    channels: Channels
    units: Units
    spike_times: dict  # unit id -> sorted np.ndarray (s)
    stimulus: Stimulus
    events: dict  # name -> np.ndarray of times (licks, rewards, ...)
    lfp_fs: dict  # probe id -> Hz

    def lfp_available(self, probe_id: int) -> bool:
        raise NotImplementedError

    def lfp_channel_ids(self, probe_id: int):
        """Channel ids that have LFP for this probe (None if not downloaded)."""
        return None

    def lfp(self, probe_id: int, t0: float, t1: float, channel_ids=None):
        """Return (times [n], data [n_channels, n] volts float32, channel_ids)."""
        raise NotImplementedError

    def running(self):
        """(times, speed cm/s) for the whole session."""
        raise NotImplementedError

    def pupil(self):
        """(times, diameter px) or None."""
        return None

    def close(self):
        pass


class Dataset:
    key: str = ""
    label: str = ""
    description: str = ""

    def __init__(self, registry):
        self.registry = registry

    def status(self) -> dict:
        return {"key": self.key, "label": self.label, "description": self.description, "available": True}

    def list_sessions(self) -> list[dict]:
        raise NotImplementedError

    def pieces(self, session_id) -> list[dict]:
        """[{key, label, kind: 'session'|'lfp', probe_id?, est_bytes?, cached}]"""
        raise NotImplementedError

    def download(self, session_id, piece_keys: list[str], progress) -> None:
        raise NotImplementedError

    def open_session(self, session_id) -> SessionData:
        raise NotImplementedError

    def mesh_provider(self):
        raise NotImplementedError

    def dataset_dir(self) -> Path:
        return self.registry.dataset_dir(self.key)
