"""Unit tests for signal helpers and the Allen table/LFP parsing code.

The Allen tests use small fake tables and a fake LFP file with the same layout
as Allen's NWB files, so they run without AllenSDK or internet.
"""

import numpy as np
import pytest

from brainviz.signal import bandpass, bin_spikes, envelope, minmax_decimate


def test_bandpass_keeps_band_and_removes_rest():
    fs = 1250
    t = np.arange(0, 2, 1 / fs)
    x = np.sin(2 * np.pi * 8 * t) + np.sin(2 * np.pi * 180 * t)
    theta = bandpass(x[None], fs, 6, 10)[0]
    ripple = bandpass(x[None], fs, 150, 250)[0]
    mid = slice(300, -300)
    assert np.corrcoef(theta[mid], np.sin(2 * np.pi * 8 * t)[mid])[0, 1] > 0.99
    assert np.corrcoef(ripple[mid], np.sin(2 * np.pi * 180 * t)[mid])[0, 1] > 0.99
    env = envelope(ripple[None])[0]
    assert abs(np.median(env[mid]) - 1) < 0.05


def test_minmax_decimate_keeps_peaks():
    t = np.arange(10000) / 1000
    y = np.zeros((1, 10000), np.float32)
    y[0, 5123] = 7
    td, yd = minmax_decimate(t, y, 100)
    assert len(td) == 200 and yd.max() == 7


def test_bin_spikes():
    edges, counts = bin_spikes([np.array([0.05, 0.15, 0.151, 0.95])], 0, 1, 0.1)
    assert counts[0].tolist() == [1, 2, 0, 0, 0, 0, 0, 0, 0, 1]


pd = pytest.importorskip("pandas")
h5py = pytest.importorskip("h5py")

from brainviz.datasets.allen_common import LfpFile, build_channels, build_stimulus, build_units  # noqa: E402


def test_build_channels_units_stimulus():
    ch = pd.DataFrame({
        "probe_id": [1, 1, 1, 2],
        "anterior_posterior_ccf_coordinate": [8000, 8000, -1, 7000],
        "dorsal_ventral_ccf_coordinate": [2000, 2040, 2080, np.nan],
        "left_right_ccf_coordinate": [8000, 8000, 8000, 7000],
        "ecephys_structure_acronym": ["CA1", "CA1", np.nan, "VISp"],
        "probe_vertical_position": [20, 40, 60, 20],
    }, index=pd.Index([10, 11, 12, 20], name="id"))
    c = build_channels(ch, ("ecephys_structure_acronym",))
    assert c.ids.tolist() == [10, 11, 12, 20]
    assert c.areas == ["CA1", "CA1", "", "VISp"]
    assert np.isnan(c.ap[2]) and np.isnan(c.dv[3])  # -1 / NaN mean unknown
    assert c.depth_index.tolist() == [0, 1, 2, 0]

    units = pd.DataFrame({
        "peak_channel_id": [11, 20, 99],
        "isi_violations": [0.1, 2.0, np.nan],
        "presence_ratio": [0.99, 0.95, 0.5],
        "amplitude_cutoff": [0.01, 0.01, 0.01],
    }, index=pd.Index([100, 101, 102], name="unit_id"))
    u = build_units(units, c)
    assert u.probe_ids.tolist() == [1, 2, -1]
    assert u.areas == ["CA1", "VISp", ""]
    assert u.good_mask().tolist() == [True, False, False]

    stim = pd.DataFrame({
        "start_time": [0.0, 10.0, 10.75, 11.5, 30.0],
        "stop_time": [10.0, 10.25, 11.0, 11.75, 30.25],
        "stimulus_name": ["spontaneous", "flashes", "flashes", "flashes", "gabors"],
        "is_change": [np.nan, False, True, False, False],
    })
    s = build_stimulus(stim)
    assert s.starts.tolist() == [10.0, 10.75, 11.5, 30.0]  # spontaneous dropped
    assert s.is_change.tolist() == [False, True, False, False]
    assert [e["name"] for e in s.epochs] == ["spontaneous", "flashes", "gabors"]


def test_lfp_file_slicing(tmp_path):
    pid = 42
    path = tmp_path / "probe_42_lfp.nwb"
    fs = 1250.0
    ts = np.arange(0, 20, 1 / fs) + 3.0
    data = np.arange(len(ts) * 3, dtype=np.float32).reshape(len(ts), 3)
    with h5py.File(path, "w") as f:
        g = f.create_group(f"acquisition/probe_{pid}_lfp/probe_{pid}_lfp_data")
        d = g.create_dataset("data", data=data)
        d.attrs["conversion"] = 2.0
        g.create_dataset("timestamps", data=ts)
        f.create_dataset("general/extracellular_ephys/electrodes/id", data=np.array([7, 8, 9]))
    lf = LfpFile(path, pid)
    t, x, ids = lf.read(5.0, 5.01, channel_ids=[9, 7])
    assert ids.tolist() == [7, 9]
    i0 = int(round((5.0 - 3.0) * fs))
    assert t[0] == pytest.approx(5.0)
    assert x.shape == (2, len(t))
    assert x[1, 0] == pytest.approx(data[i0, 2] * 2.0)
    lf.close()
