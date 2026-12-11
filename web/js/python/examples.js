// Ready-made analyses for the Python panel. Each works on any dataset; the ones that
// need spike times or LFP say so when those are not on the device yet.

export const EXAMPLES = [
  {
    title: "What is in this session",
    note: "no download needed",
    code: `# A first look: parts of the session, neurons per area, events
print(session)
show(session.parts)
u = session.units
print("\\nGood neurons per area:")
show(u[u.good].groupby("area").size().sort_values(ascending=False).head(15))
print("\\nEvents:", {k: len(v) for k, v in session.events.items()})`,
  },
  {
    title: "Firing rates by area",
    note: "no download needed",
    code: `# Median firing rate of the good neurons in each area (areas with 3 or more)
u = session.units[session.units.good]
top = u.groupby("area").rate.agg(["median", "count"]).query("count >= 3").sort_values("median")
assert len(top), "No area has 3 or more good neurons"
fig, ax = plt.subplots(figsize=(6, 0.22 * len(top) + 1.2))
ax.barh(top.index, top["median"], color="tab:blue")
for i, n in enumerate(top["count"]):
    ax.text(top["median"].iloc[i], i, f"  {n}", va="center", fontsize=8, color="gray")
ax.set_xlabel("median firing rate (spikes/s)")
ax.set_title("Good neurons per area (grey: how many)")`,
  },
  {
    title: "Raster around the time cursor",
    note: "needs spike times",
    code: `# Spikes of every good neuron 5 s either side of the time cursor, sorted by probe and depth
t0, t1 = viewer.time - 5, viewer.time + 5
u = session.units[session.units.good].sort_values(["probe", "depth"])
spikes = await session.spikes(u, t0, t1)
fig, (ax, ax2) = plt.subplots(2, 1, sharex=True, figsize=(7, 5), height_ratios=[4, 1])
ax.eventplot([spikes[i] for i in u.index], colors="k", linewidths=0.4)
ax.set_ylabel("neuron (by probe, depth)")
run = session.running.query("@t0 <= t <= @t1")
ax2.plot(run.t, run.speed)
ax2.set_xlabel("time (s)"); ax2.set_ylabel("running (cm/s)")`,
  },
  {
    title: "Responses to the stimuli (PSTH)",
    note: "needs spike times",
    code: `# Average response of each area's good neurons around the stimulus onsets
onsets = session.events["stimulus_onsets"]
assert len(onsets), "This session has no stimulus onsets"
if len(onsets) > 2000:   # a sample is enough
    onsets = np.sort(np.random.default_rng(0).choice(onsets, 2000, replace=False))
u = session.units[session.units.good]
spikes = await session.spikes(u)
fig, ax = plt.subplots()
for area in u.area.value_counts().head(6).index:      # the 6 areas with most neurons
    ids = u.index[u.area == area]
    t, rate = psth([spikes[i] for i in ids], onsets, window=(-0.25, 0.5), dt=0.01)
    ax.plot(t, rate, label=f"{area} ({len(ids)})")
ax.axvline(0, color="grey", ls=":")
ax.set_xlabel("time from stimulus onset (s)"); ax.set_ylabel("spikes/s per neuron")
ax.legend(fontsize=8)`,
  },
  {
    title: "Running and firing",
    note: "needs spike times",
    code: `# Does each neuron fire more when the mouse runs? Correlation over 1 s bins
run = session.running
assert len(run), "This session has no running speed"
u = session.units[session.units.good]
spikes = await session.spikes(u)
t, counts = bin_spikes(spikes, 0, session.duration, dt=1.0)
speed = np.interp(t, run.t, run.speed.abs())
r = np.array([np.corrcoef(c, speed)[0, 1] if c.std() > 0 else np.nan for c in counts])
u = u.assign(run_corr=r)
fig, ax = plt.subplots()
ax.hist(r[np.isfinite(r)], bins=40)
ax.axvline(0, color="grey", ls=":")
ax.set_xlabel("correlation of firing with running speed"); ax.set_ylabel("neurons")
print("Areas whose neurons follow running most (median correlation):")
show(u.groupby("area").run_corr.median().sort_values(ascending=False).head(8))`,
  },
  {
    title: "LFP power spectrum",
    note: "reads 10 s of LFP",
    code: `# Power spectrum of each probe's LFP, 10 s around the time cursor (median over channels)
from scipy.signal import welch
assert session.probes.lfp.any(), "No probe in this session has an LFP file"
t0 = max(0, viewer.time - 5)
fig, ax = plt.subplots()
for pid, p in session.probes[session.probes.lfp].iterrows():
    lfp = await session.lfp(pid, t0, t0 + 10)
    # one channel at a time: all at once is too big for Python in the browser (32-bit)
    spectra = [welch(x, fs=lfp.fs, nperseg=int(lfp.fs)) for x in lfp.data]
    f, pxx = spectra[0][0], np.array([s[1] for s in spectra])
    ax.semilogy(f, np.nanmedian(pxx, axis=0), label=p["name"])
ax.set_xlim(0, 200)
ax.set_xlabel("frequency (Hz)"); ax.set_ylabel("power (µV²/Hz)")
ax.legend(fontsize=8)`,
  },
  {
    title: "Decode the mouse's choice",
    note: "wheel tasks; needs spike times",
    code: `# Can each area's neurons tell which way the mouse will turn the wheel?
# Spike counts 0–0.3 s after the stimulus, logistic regression, 5-fold cross-validation.
# (Choice and stimulus side go together on most trials, so this mixes both.)
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import cross_val_score
trials = await session.trials()
trials = trials[trials.choice.isin([-1, 1])]
u = session.units[session.units.good]
spikes = await session.spikes(u)
on = trials.start.to_numpy()
X = np.column_stack([np.searchsorted(s, on + 0.3) - np.searchsorted(s, on) for s in spikes.values()])
y = trials.choice.to_numpy()
acc = {}
for area in u.area.value_counts().index[:10]:
    cols = np.flatnonzero((u.area == area).to_numpy())
    if len(cols) >= 5:
        acc[area] = cross_val_score(LogisticRegression(C=0.1, max_iter=2000), np.log1p(X[:, cols]), y, cv=5).mean()
chance = max(np.mean(y == 1), np.mean(y == -1))
s = pd.Series(acc).sort_values()
fig, ax = plt.subplots()
ax.barh(s.index, s.values)
ax.axvline(chance, color="r", ls=":", label=f"always guessing the commoner side ({chance:.0%})")
ax.set_xlabel(f"accuracy over {len(y)} trials"); ax.legend(fontsize=8)`,
  },
  {
    title: "Bookmark population bursts",
    note: "needs spike times; adds bookmarks",
    code: `# Find the 10 moments when the good neurons fire most together, bookmark them and go to the strongest
from scipy.signal import find_peaks
u = session.units[session.units.good]
spikes = await session.spikes(u)
dt = 0.025
counts, edges = np.histogram(np.concatenate(list(spikes.values())), np.arange(0, session.duration, dt))
pop = counts / len(u) / dt                       # spikes/s per neuron
z = (pop - np.median(pop)) / pop.std()
peaks, _ = find_peaks(z, distance=int(2 / dt))    # at least 2 s apart
best = peaks[np.argsort(z[peaks])][-10:]
for k in sorted(best):
    viewer.bookmark(edges[k], f"burst z={z[k]:.1f}")
viewer.goto(edges[best[-1]])
fig, ax = plt.subplots()
ax.plot(edges[:-1], z, lw=0.5)
ax.plot(edges[best], z[best], "rv")
ax.set_xlabel("time (s)"); ax.set_ylabel("population rate (z)")`,
  },
];
