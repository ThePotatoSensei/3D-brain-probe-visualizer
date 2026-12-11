"""Signal helpers: filtering, envelopes, decimation, spike binning, smoothing.

Only numpy is used so the server runs without scipy.
"""

from __future__ import annotations

import numpy as np

# Named LFP bands (Hz). "none" means no filtering.
BANDS = {
    "none": None,
    "delta": (1.0, 4.0),
    "theta": (6.0, 10.0),
    "beta": (15.0, 30.0),
    "gamma": (30.0, 80.0),
    "ripple": (150.0, 250.0),
}


def band_range(name_or_range) -> tuple[float, float] | None:
    if name_or_range is None:
        return None
    if isinstance(name_or_range, str):
        if name_or_range in BANDS:
            return BANDS[name_or_range]
        lo, hi = (float(x) for x in name_or_range.split(","))
        return lo, hi
    lo, hi = name_or_range
    return float(lo), float(hi)


def _fft_mask(n: int, fs: float, lo: float, hi: float) -> np.ndarray:
    """Band-pass gain over rfft bins, with cosine-tapered edges."""
    f = np.fft.rfftfreq(n, 1.0 / fs)
    gain = np.zeros_like(f)
    width_lo = max(0.5, 0.15 * lo)
    width_hi = max(1.0, 0.1 * hi)
    inside = (f >= lo) & (f <= hi)
    gain[inside] = 1.0
    ramp_lo = (f >= lo - width_lo) & (f < lo)
    gain[ramp_lo] = 0.5 * (1 - np.cos(np.pi * (f[ramp_lo] - (lo - width_lo)) / width_lo))
    ramp_hi = (f > hi) & (f <= hi + width_hi)
    gain[ramp_hi] = 0.5 * (1 + np.cos(np.pi * (f[ramp_hi] - hi) / width_hi))
    return gain


def bandpass(x: np.ndarray, fs: float, lo: float, hi: float) -> np.ndarray:
    """Zero-phase FFT band-pass along the last axis. NaNs are treated as 0."""
    x = np.nan_to_num(np.asarray(x, dtype=np.float64))
    n = x.shape[-1]
    if n < 4:
        return x.astype(np.float32)
    hi = min(hi, fs / 2 * 0.98)
    X = np.fft.rfft(x - x.mean(axis=-1, keepdims=True), axis=-1)
    X *= _fft_mask(n, fs, lo, hi)
    return np.fft.irfft(X, n=n, axis=-1).astype(np.float32)


def envelope(x: np.ndarray) -> np.ndarray:
    """Amplitude envelope via the analytic signal (FFT Hilbert transform)."""
    x = np.asarray(x, dtype=np.float64)
    n = x.shape[-1]
    X = np.fft.fft(x, axis=-1)
    h = np.zeros(n)
    if n % 2 == 0:
        h[0] = h[n // 2] = 1
        h[1 : n // 2] = 2
    else:
        h[0] = 1
        h[1 : (n + 1) // 2] = 2
    return np.abs(np.fft.ifft(X * h, axis=-1)).astype(np.float32)


def minmax_decimate(t: np.ndarray, y: np.ndarray, n_buckets: int):
    """Reduce samples to min/max pairs per bucket so peaks stay visible.

    y: [..., n]. Returns (t_out [2*b], y_out [..., 2*b]).
    """
    n = y.shape[-1]
    if n <= 2 * n_buckets:
        return t, y
    edges = np.linspace(0, n, n_buckets + 1).astype(int)
    starts = edges[:-1]
    ymin = np.minimum.reduceat(y, starts, axis=-1)
    ymax = np.maximum.reduceat(y, starts, axis=-1)
    tb = t[starts]
    tb2 = t[np.minimum(edges[1:] - 1, n - 1)]
    t_out = np.empty(2 * n_buckets, dtype=t.dtype)
    t_out[0::2] = tb
    t_out[1::2] = (tb + tb2) / 2
    y_out = np.empty(y.shape[:-1] + (2 * n_buckets,), dtype=y.dtype)
    # keep the original order of min/max within a bucket roughly: min then max
    y_out[..., 0::2] = ymin
    y_out[..., 1::2] = ymax
    return t_out, y_out


def mean_bins(t: np.ndarray, y: np.ndarray, edges: np.ndarray) -> np.ndarray:
    """Mean of y (last axis, sampled at times t) in each [edges[i], edges[i+1]) bin."""
    idx = np.searchsorted(t, edges)
    out = np.full(y.shape[:-1] + (len(edges) - 1,), np.nan, dtype=np.float32)
    for i in range(len(edges) - 1):
        a, b = idx[i], idx[i + 1]
        if b > a:
            out[..., i] = np.nanmean(y[..., a:b], axis=-1)
    return out


def bin_spikes(spike_lists, t0: float, t1: float, dt: float) -> tuple[np.ndarray, np.ndarray]:
    """Counts per unit per bin. spike_lists: list of sorted arrays."""
    n_bins = max(1, int(round((t1 - t0) / dt)))
    edges = t0 + dt * np.arange(n_bins + 1)
    counts = np.zeros((len(spike_lists), n_bins), dtype=np.float32)
    for i, st in enumerate(spike_lists):
        if st is None or len(st) == 0:
            continue
        idx = np.searchsorted(st, edges)
        counts[i] = np.diff(idx)
    return edges, counts


def gaussian_smooth(x: np.ndarray, sigma_bins: float) -> np.ndarray:
    """Gaussian smoothing along the last axis (same length, edge-normalised)."""
    if sigma_bins <= 0.3:
        return x
    half = int(np.ceil(3 * sigma_bins))
    k = np.exp(-0.5 * (np.arange(-half, half + 1) / sigma_bins) ** 2)
    k /= k.sum()
    flat = x.reshape(-1, x.shape[-1]).astype(np.float64)
    ones = np.ones(flat.shape[-1])
    norm = np.convolve(ones, k, mode="same")
    out = np.empty_like(flat)
    for i in range(flat.shape[0]):
        out[i] = np.convolve(flat[i], k, mode="same") / norm
    return out.reshape(x.shape).astype(np.float32)


def spectrogram(t: np.ndarray, x: np.ndarray, fs: float, t0: float, t1: float, cols: int = 300, fmax: float = 300.0):
    """Hann-window spectrogram (~0.4 s windows), power x frequency in dB.
    Returns (centre times, freqs, db[cols, nf]); same as the website's version."""
    N = 1 << int(np.ceil(np.log2(max(2, round(fs * 0.4)))))
    half = N // 2
    nf = min(half, int(fmax * N / fs))
    a, b = np.searchsorted(t, t0), np.searchsorted(t, t1)
    n = max(1, min(cols, b - a))
    centres = a + np.round((np.arange(n) + 0.5) * (b - a) / n).astype(int)
    win = np.hanning(N)
    xp = np.pad(np.nan_to_num(np.asarray(x, float)), (half, half))
    seg = np.stack([xp[c: c + N] for c in centres])
    seg = (seg - seg.mean(axis=1, keepdims=True)) * win
    spec = np.abs(np.fft.rfft(seg, axis=1))[:, 1: nf + 1] ** 2
    f = np.arange(1, nf + 1) * fs / N
    db = 10 * np.log10(spec * f + 1e-30)
    return t[np.clip(centres, 0, len(t) - 1)], f, db.astype(np.float32)


def ripple_baseline(x: np.ndarray, fs: float) -> dict:
    """Median and robust SD (MAD x 1.4826) of the 150-250 Hz envelope."""
    env = envelope(bandpass(np.asarray(x, float)[None, :], fs, 150, 250))[0]
    edge = int(fs * 0.1)
    env = env[edge: len(env) - edge] if len(env) > 3 * edge else env
    med = float(np.median(env))
    return {"median": med, "sd": max(1e-12, float(np.median(np.abs(env - med)) * 1.4826)), "seconds": len(env) / fs}


def detect_ripples(t, x, fs, stats, speed_at=None, run_max=np.inf, peak_sd=5.0, edge_sd=2.0):
    """Same rules as the website: peak > 5 SD of a longer baseline, edges at 2 SD,
    20-300 ms, mouse still, narrowband (150-250 Hz above 300-500 Hz), frequency
    from zero crossings in 100-300 Hz. -> (events, rejected)"""
    out, rej = [], {"running": 0, "broadband": 0}
    if stats is None or len(x) < fs * 0.2:
        return out, rej
    x = np.asarray(x, float)[None, :]
    env = envelope(bandpass(x, fs, 150, 250))[0]
    fast = envelope(bandpass(x, fs, 300, min(500, fs * 0.45)))[0]
    wide = bandpass(x, fs, 100, 300)[0]
    thr, edge = stats["median"] + peak_sd * stats["sd"], stats["median"] + edge_sd * stats["sd"]
    i = 0
    while i < len(env):
        if env[i] < thr:
            i += 1
            continue
        a = b = i
        while a > 0 and env[a - 1] > edge:
            a -= 1
        while b < len(env) - 1 and env[b + 1] > edge:
            b += 1
        i = b + 1
        dur = t[b] - t[a]
        if dur < 0.02 or dur > 0.3:
            continue
        if env[a: b + 1].sum() < 2 * fast[a: b + 1].sum():
            rej["broadband"] += 1
            continue
        pk = a + int(np.argmax(env[a: b + 1]))
        if speed_at is not None and abs(speed_at(t[pk])) > run_max:
            rej["running"] += 1
            continue
        if out and t[a] - out[-1]["stop"] < 0.015:
            out[-1]["stop"] = float(t[b])
            continue
        zc = int(np.sum(np.diff(np.signbit(wide[a: b + 1])) != 0))
        out.append({"start": float(t[a]), "stop": float(t[b]), "peak": float(t[pk]), "freq": round(zc / 2 / dur),
                    "sd": round(float((env[pk] - stats["median"]) / stats["sd"]), 1)})
    return out, rej
