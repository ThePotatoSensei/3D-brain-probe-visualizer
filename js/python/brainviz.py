"""Python in the page: the open session's data as numpy / pandas, and a few viewer controls.

This module is loaded once by py-worker.js. Cells run in their own namespace with
np, pd, plt, session, viewer and the helpers below already imported.
"""

import io
import sys
import traceback

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from pyodide.code import eval_code_async
from pyodide.ffi import JsException, to_js

try:
    from pyodide.ffi import jsnull  # JavaScript null (not None) in Pyodide 0.27+
except ImportError:  # older Pyodide: null is None already
    jsnull = None

pd.set_option("display.width", 110)
pd.set_option("display.max_columns", 12)
pd.set_option("display.max_rows", 40)
plt.rcParams.update({"figure.figsize": (6.4, 3.6), "figure.dpi": 100, "axes.spines.top": False, "axes.spines.right": False})

# set by the worker: request(op, args) -> Promise, emit(kind, payload)
_request = None
_emit = None
_context = {}


def _set_bridge(request, emit):
    global _request, _emit
    _request, _emit = request, emit


def _set_context(ctx):
    global _context
    _context = ctx.to_py() if hasattr(ctx, "to_py") else dict(ctx)


def _js_args(d):
    import js

    return to_js(d, dict_converter=js.Object.fromEntries)


def _message(e):
    s = str(e)
    for p in ("Error: ", "ApiError: "):
        s = s.removeprefix(p)
    return s


async def _call(op, **args):
    try:
        r = await _request(op, _js_args({**args, "_key": _context.get("key")}))
    except JsException as e:
        raise RuntimeError(_message(e)) from None
    return _clean(r.to_py() if hasattr(r, "to_py") else r)


def _clean(x):
    """JavaScript null -> None, through dicts and lists (typed arrays come as memoryviews)."""
    if x is jsnull:
        return None
    if isinstance(x, dict):
        return {k: _clean(v) for k, v in x.items()}
    if isinstance(x, list):
        return [_clean(v) for v in x]
    return x


def _notify(op, **args):
    _emit("viewer", _js_args({"op": op, **args}))


def _arr(x, dtype=float):
    if x is None:
        return np.zeros(0, dtype)
    if isinstance(x, memoryview):
        return np.array(x, dtype=dtype)
    return np.asarray(x, dtype=dtype)


class NoSession(RuntimeError):
    pass


# --------------------------------------------------------------------------- session
class Session:
    """The session open in the viewer.

    Tables (pandas):  units, channels, probes, parts, running, pupil
    Arrays (numpy):   events["stimulus_onsets"], events["licks"], ...
    Downloads (use await):
        await session.spikes(units, t0, t1)        -> {unit id: spike times (s)}
        await session.lfp(probe, t0, t1, channels) -> LFP (t, data in µV, channels, fs)
        await session.stimulus()                   -> {table name: DataFrame}
        await session.trials()                     -> the task's trials (wheel tasks)
    """

    def __init__(self):
        self._key = None
        self._info = None
        self._stim = None

    async def _refresh(self):
        key = _context.get("key")
        if not key:
            self._key, self._info, self._stim = None, None, None
            return
        if key != self._key:
            self._info = await _call("info")
            self._key, self._stim = key, None

    def _need(self):
        if self._info is None:
            raise NoSession("No session is open. Pick one in the Sessions tab first.")
        return self._info

    def __repr__(self):
        if self._info is None:
            return "<no session open>"
        m = self._info["meta"]
        u = self.units
        return (f"<session {m['label']} · {m['dataset']} · {m['duration'] / 60:.1f} min · "
                f"{len(self.probes)} probes · {len(u)} neurons ({int(u.good.sum())} good)>")

    # ---- plain facts
    @property
    def id(self):
        return self._need()["meta"]["session_id"]

    @property
    def dataset(self):
        return self._need()["meta"]["dataset"]

    @property
    def label(self):
        return self._need()["meta"]["label"]

    @property
    def duration(self):
        """Length of the session in seconds."""
        return float(self._need()["meta"]["duration"])

    @property
    def description(self):
        return self._need()["meta"].get("description") or ""

    # ---- tables
    @property
    def probes(self):
        m = self._need()["meta"]
        ch = m["channels"]
        counts = pd.Series(list(ch["probe_ids"])).value_counts()
        rows = [{"id": int(p["id"]), "name": p["name"], "lfp": bool(p.get("lfp")), "n_channels": int(counts.get(int(p["id"]), 0))}
                for p in m["probes"]]
        return pd.DataFrame(rows, columns=["id", "name", "lfp", "n_channels"]).set_index("id")

    @property
    def channels(self):
        m = self._need()["meta"]
        ch = m["channels"]
        names = {int(p["id"]): p["name"] for p in m["probes"]}
        df = pd.DataFrame({
            "id": _arr(ch["ids"], int),
            "probe": [names.get(int(p), str(p)) for p in ch["probe_ids"]],
            "area": list(ch["areas"]),
            "ap": _arr([np.nan if v is None else v for v in ch["ap"]]),
            "dv": _arr([np.nan if v is None else v for v in ch["dv"]]),
            "lr": _arr([np.nan if v is None else v for v in ch["lr"]]),
            "depth": _arr(ch["depth_index"], int),
        })
        return df.set_index("id")

    @property
    def units(self):
        """One row per neuron. good = passes the quality filter used in the viewer.
        rate = average spikes per second over the whole session. depth = site number
        along the probe from the tip; ap/dv/lr = position of its peak channel (µm)."""
        m = self._need()["meta"]
        u = m["units"]
        ch = self.channels
        cid = _arr(u["channel_ids"], int)
        pos = ch.reindex(cid)
        names = {int(p["id"]): p["name"] for p in m["probes"]}
        df = pd.DataFrame({
            "id": _arr(u["ids"], int),
            "probe": [names.get(int(p), "") for p in u["probe_ids"]],
            "channel": cid,
            "area": [a or "" for a in u["areas"]],
            "good": _arr(u["good"], bool),
            "rate": _arr(u["mean_rate"]),
            "depth": pos["depth"].to_numpy(),
            "ap": pos["ap"].to_numpy(), "dv": pos["dv"].to_numpy(), "lr": pos["lr"].to_numpy(),
            "isi_violations": _arr([np.nan if v is None else v for v in u["isi_violations"]]),
            "presence_ratio": _arr([np.nan if v is None else v for v in u["presence_ratio"]]),
            "amplitude_cutoff": _arr([np.nan if v is None else v for v in u["amplitude_cutoff"]]),
        })
        return df.set_index("id")

    @property
    def parts(self):
        """The parts of the session (task blocks, passive stimuli, spontaneous...)."""
        ep = self._need()["meta"].get("epochs") or []
        return pd.DataFrame([{"name": e["name"], "start": e["start"], "stop": e["stop"]} for e in ep], columns=["name", "start", "stop"])

    @property
    def events(self):
        """Times (s) of stimulus onsets, licks, rewards... as numpy arrays."""
        return {k: _arr(v) for k, v in self._need()["events"].items()}

    @property
    def running(self):
        """Running speed in cm/s (negative = backwards on a wheel)."""
        r = self._need()["running"]
        return pd.DataFrame({"t": _arr(r["t"]), "speed": _arr(r["v"])})

    @property
    def pupil(self):
        """Pupil size over time, or None when the session has no eye tracking."""
        p = self._need().get("pupil")
        if not p:
            return None
        return pd.DataFrame({"t": _arr(p["t"]), "diameter": _arr(p["d"])})

    # ---- downloads
    def _unit_ids(self, units, good_only=True):
        table = self.units
        if units is None:
            sel = table.index[table.good] if good_only else table.index
            return [int(x) for x in sel]
        if isinstance(units, pd.DataFrame):
            units = units.index
        if isinstance(units, (int, np.integer)):
            units = [units]
        ids = [int(x) for x in units]
        unknown = [x for x in ids if x not in table.index]
        if unknown:
            raise KeyError(f"No neuron with id {unknown[0]} in this session (use session.units.index)")
        return ids

    async def spikes(self, units=None, t0=0.0, t1=None, good_only=True):
        """Spike times (seconds) of each neuron between t0 and t1.

        units: None (all good neurons), an id, a list of ids, or a slice of session.units.
        Returns {unit id: numpy array}. Needs the spike times downloaded ("What to download…").
        """
        await self._refresh()
        ids = self._unit_ids(units, good_only)
        t1 = self.duration if t1 is None else float(t1)
        r = await _call("spikes", units=ids, t0=float(t0), t1=t1)
        off = _arr(r["offsets"], np.int64)
        times = _arr(r["times"], np.float64)
        ready = _arr(r["ready"], bool)
        missing = [i for i, ok in zip(ids, ready) if not ok]
        if missing:
            frac = r.get("fraction", 0)
            if not r.get("wanted", True):
                hint = 'Choose "Spike times" in "What to download…" (Sessions tab), then run this again.'
            else:
                hint = f"They are still downloading ({frac * 100:.0f}% done); run this again when it finishes."
            raise RuntimeError(f"Spike times of {len(missing)} of these {len(ids)} neurons are not on this device yet. {hint}")
        return {i: times[off[k]:off[k + 1]] for k, i in enumerate(ids)}

    async def lfp(self, probe=None, t0=None, t1=None, channels=None):
        """LFP of one probe between t0 and t1 (at most 120 s per call).

        probe: name or id (default: the first probe with LFP). channels: list of channel ids (default all).
        Returns an LFP object: .t (s), .data (channels x samples, µV), .channels (ids), .fs (Hz).
        """
        await self._refresh()
        pr = self.probes
        if probe is None:
            withlfp = pr.index[pr.lfp]
            if not len(withlfp):
                raise RuntimeError("No probe in this session has an LFP file.")
            pid = int(withlfp[0])
        elif isinstance(probe, str):
            hit = pr.index[pr.name == probe]
            if not len(hit):
                raise KeyError(f"No probe named {probe!r}; probes: {', '.join(pr.name)}")
            pid = int(hit[0])
        else:
            pid = int(probe)
        if t0 is None:
            t0 = viewer.time
        if t1 is None:
            t1 = t0 + 10
        if t1 - t0 > 120:
            raise ValueError("Ask for at most 120 s of LFP per call (loop over pieces for longer stretches).")
        r = await _call("lfp", probe=pid, t0=float(t0), t1=float(t1), channels=None if channels is None else [int(c) for c in channels])
        if r.get("message"):
            raise RuntimeError(r["message"])
        ids = _arr(r["ids"], int)
        t = _arr(r["t"])
        data = _arr(r["data"], np.float32).reshape(len(ids), len(t)) if len(ids) else np.zeros((0, len(t)), np.float32)
        return LFP(t, data, ids, float(r["fs"]), pr.loc[pid, "name"])

    async def stimulus(self):
        """What was shown, one DataFrame per stimulus table: start, stop and the stimulus' properties."""
        await self._refresh()
        self._need()
        if self._stim is None:
            r = await _call("stimulus")
            out = {}
            for tb in r.get("tables", []):
                cols = {"start": _arr(tb["starts"]), "stop": _arr(tb.get("stops") or [np.nan] * len(tb["starts"]))}
                for k, v in (tb.get("cols") or {}).items():
                    if v is None:
                        continue
                    v = list(v)
                    if len(v) != len(cols["start"]):
                        continue
                    cols[k] = v
                name, n = tb["table"], 2
                while name in out:
                    name = f"{tb['table']}_{n}"
                    n += 1
                out[name] = pd.DataFrame(cols)
            self._stim = out
        return {k: v.copy() for k, v in self._stim.items()}

    async def trials(self):
        """The wheel task's trials (IBL, Steinmetz): onset, contrasts, choice (+1/-1/0) and feedback (+1 reward / -1)."""
        st = await self.stimulus()
        if "task" not in st:
            raise RuntimeError(f"This session has no wheel-task trials table. Its stimulus tables: {', '.join(st) or 'none'}")
        return st["task"]


class LFP:
    def __init__(self, t, data, channels, fs, probe):
        self.t, self.data, self.channels, self.fs, self.probe = t, data, channels, fs, probe

    def __repr__(self):
        dur = (self.t[-1] - self.t[0]) if len(self.t) else 0
        return (f"<LFP {self.probe}: {len(self.channels)} channels x {len(self.t)} samples at {self.fs:g} Hz, "
                f"{dur:.1f} s from {self.t[0] if len(self.t) else 0:.1f} s; data in µV>")

    def channel(self, cid):
        """The trace of one channel id."""
        k = int(np.flatnonzero(self.channels == int(cid))[0])
        return self.data[k]


# --------------------------------------------------------------------------- viewer
class Viewer:
    """Control the viewer from Python. viewer.time / viewer.window are read when the cell starts."""

    @property
    def time(self):
        return float(_context.get("time", 0.0))

    @property
    def window(self):
        """(t0, t1) shown in the trace view when the cell started."""
        w = _context.get("window") or [self.time - 1, self.time + 1]
        return float(w[0]), float(w[1])

    def goto(self, t):
        """Move the time cursor to t seconds."""
        _notify("goto", t=float(t))

    def bookmark(self, t, label=""):
        """Add a bookmark at t seconds (see the Bookmarks tab)."""
        _notify("bookmark", t=float(t), label=str(label))

    def select_area(self, area):
        """Show and trace one brain area, e.g. viewer.select_area("CA1")."""
        _notify("select", mode="area", area=str(area))

    def select_probe(self, probe):
        """Show and trace one probe, by name."""
        _notify("select", mode="probe", probe=str(probe))

    def select_all(self):
        _notify("select", mode="all")

    def __repr__(self):
        return f"<viewer at {self.time:.2f} s>"


session = Session()
viewer = Viewer()


# --------------------------------------------------------------------------- helpers
def bin_spikes(spikes, t0, t1, dt=0.01):
    """Count spikes in bins. spikes: {id: times} from session.spikes.
    Returns (bin centres, counts array of shape (neurons, bins)), rows in the dict's order."""
    edges = np.arange(t0, t1 + dt / 2, dt)
    counts = np.vstack([np.histogram(v, edges)[0] for v in spikes.values()]) if spikes else np.zeros((0, len(edges) - 1))
    return (edges[:-1] + edges[1:]) / 2, counts


def psth(times, events, window=(-0.5, 1.0), dt=0.01):
    """Average firing rate (spikes/s) around events. times: one neuron's spike times or a
    list/dict of several (summed, then divided by their number). Returns (bin centres, rate)."""
    if isinstance(times, dict):
        times = list(times.values())
    if isinstance(times, np.ndarray) and times.ndim == 1:
        times = [times]
    edges = np.arange(window[0], window[1] + dt / 2, dt)
    events = np.asarray(events, float)
    st = np.sort(np.concatenate([np.asarray(x, float) for x in times])) if len(times) else np.zeros(0)
    # every spike within the window of every event, without a loop over events
    lo, hi = np.searchsorted(st, events + window[0]), np.searchsorted(st, events + window[1])
    n = hi - lo
    idx = np.repeat(lo - np.concatenate([[0], np.cumsum(n)[:-1]]), n) + np.arange(n.sum())
    rel = st[idx] - np.repeat(events, n)
    total = np.histogram(rel, edges)[0]
    norm = max(1, len(events)) * max(1, len(times))
    return (edges[:-1] + edges[1:]) / 2, total / norm / dt


def show(obj=None):
    """Print a table or value in full width, or (with no argument) draw the figures now."""
    if obj is None:
        _flush_figures()
        return
    _emit("text", _render(obj))


display = show


def guide():
    """What is ready to use."""
    print("Ready in every cell: np, pd, plt, session, viewer, bin_spikes, psth, show.")
    print(Session.__doc__)
    print(Viewer.__doc__)
    print("viewer.goto(t)  viewer.bookmark(t, 'note')  viewer.select_area('CA1')  viewer.select_probe(name)  viewer.select_all()")
    print()
    print("bin_spikes(spikes, t0, t1, dt) -> (times, counts)      psth(times, events, window, dt) -> (times, rate)")
    print("Figures made with plt are shown when the cell finishes (or at plt.show()).")
    print("Other packages (scipy, sklearn, statsmodels...) load when you import them.")


# --------------------------------------------------------------------------- running cells
def _render(obj):
    if isinstance(obj, pd.DataFrame):
        return obj.to_string(max_rows=40, max_cols=12) + (f"\n[{len(obj)} rows]" if len(obj) > 40 else "")
    if isinstance(obj, pd.Series):
        return obj.to_string(max_rows=40) + (f"\n[{len(obj)} rows]" if len(obj) > 40 else "")
    if isinstance(obj, np.generic):
        return repr(obj.item())
    if isinstance(obj, np.ndarray):
        with np.printoptions(threshold=200, edgeitems=5, linewidth=100):
            return repr(obj)
    return repr(obj)


def _is_plot_object(x):
    """Values like Text(...) or [<Line2D>] left by the last plotting line: not worth printing."""
    from matplotlib.artist import Artist

    if isinstance(x, (list, tuple)) and x:
        return all(isinstance(v, Artist) for v in x)
    return isinstance(x, Artist)


def _flush_figures():
    for num in plt.get_fignums():
        fig = plt.figure(num)
        buf = io.BytesIO()
        fig.savefig(buf, format="png", bbox_inches="tight", facecolor="white")
        _emit("figure", to_js(buf.getvalue()))
    plt.close("all")


plt.show = lambda *a, **k: _flush_figures()

NS = {"np": np, "pd": pd, "plt": plt, "session": session, "viewer": viewer, "bin_spikes": bin_spikes,
      "psth": psth, "show": show, "display": display, "guide": guide, "__name__": "__main__"}


async def _run(code):
    """Run one cell. Returns the text of its last value, or None."""
    try:
        await session._refresh()
        res = await eval_code_async(code, NS, filename="<cell>")
        _flush_figures()
        if res is None or _is_plot_object(res):
            return None
        return _render(res)
    except BaseException as e:  # noqa: BLE001 - show every error in the panel
        _flush_figures()
        sys.last_value = e
        _emit("error", _format_error(e))
        return None


def _format_error(e):
    """The traceback from the cell on, without the frames of this module and Pyodide."""
    tb = e.__traceback__
    while tb is not None and tb.tb_frame.f_code.co_filename != "<cell>":
        tb = tb.tb_next
    te = traceback.TracebackException(type(e), e, tb)
    inner = (__file__, "/_pyodide/", "/pyodide/")
    te.stack = traceback.StackSummary.from_list([f for f in te.stack if not any(s in f.filename for s in inner)])
    return "".join(te.format()).rstrip()
