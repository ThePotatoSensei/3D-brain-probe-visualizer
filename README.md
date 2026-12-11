# 3D brain probe visualizer

A web page for exploring public Neuropixels recordings (Allen Institute, OpenScope, Steinmetz et al. 2019, the IBL Brain-Wide Map). A translucent 3D mouse brain shows where every probe, recording channel and neuron sits, and they light up with activity while the classic stacked traces play alongside, all on one shared time cursor.

![The viewer during a sharp-wave ripple: CA1 lights up in 3D while the traces show the ripple, the population burst and the still mouse](docs/screenshot.png)

*Demo session at a sharp-wave ripple: the CA1 channels glow in 3D at the moment the pyramidal-layer LFP shows the ripple and the CA1 population rate spikes.*

## What it does

- **Several datasets, plus an offline demo.** Pick one in the **Dataset** menu at the top:
  - **Allen Institute:** [Visual Coding – Neuropixels](https://portal.brain-map.org/explore/circuits/visual-coding-neuropixels) ([DANDI 000021](https://dandiarchive.org/dandiset/000021)), [Visual Behavior – Neuropixels](https://portal.brain-map.org/explore/circuits/visual-behavior-neuropixels) ([000713](https://dandiarchive.org/dandiset/000713)), Functional Connectivity ([000022](https://dandiarchive.org/dandiset/000022)), and OpenScope projects recorded on the same pipeline: Predictive Processing ([001637](https://dandiarchive.org/dandiset/001637)), Cross-Species V2 ([001568](https://dandiarchive.org/dandiset/001568)), Psycode ([001417](https://dandiarchive.org/dandiset/001417)), Global/Local Oddball ([000253](https://dandiarchive.org/dandiset/000253)), Vision2Hippocampus ([000690](https://dandiarchive.org/dandiset/000690)).
  - **Other labs:** Steinmetz et al. 2019 ([000017](https://dandiarchive.org/dandiset/000017)): ~30,000 neurons in 42 regions during a left/right contrast task, no LFP in these files. IBL Brain-Wide Map ([000409](https://dandiarchive.org/dandiset/000409)): recordings across almost the whole brain during a visual decision task; only the processed files are used, so no LFP.
  - **Demo:** synthetic sessions that work without internet, so every feature can be tried right away.
- **You choose what to download (website).** Opening a session reads only its info (a few MB). A **What to download** window then shows what the session's files on DANDI contain and their sizes, and lets you keep spike times (all or nothing) and LFP (which probes, which stretch of time, which channels) on your device, with a live size and time estimate. LFP you do not keep is streamed while you watch.
- **What the mouse does.** The Sessions tab explains each dataset's task and lists the parts of the open session (task blocks, passive replay, stimulus blocks, spontaneous activity) with what each means; click one to jump there.
- **Cache manager.** See the size of every stored piece and delete pieces or whole sessions one by one or in bulk.
- **3D brain.** Brain and brain-area meshes from the Allen CCF atlas, with probe shafts, channels and neurons (units) placed at their atlas coordinates. Channels light up by **spike rate** (default) or **LFP band power** (theta, gamma, ripple, …). The channels shown in the trace panel are marked in white.
- **Trace panel.** LFP and spike rasters of the chosen channels, population firing rate per area, running speed, pupil diameter, visual stimulation ON/OFF and task events (licks, rewards, image changes). Optional spectrogram rows with a sharp-wave ripple detector. Each row has a scale bar.
- **Stimulus and behaviour windows.** Windows show what was on the mouse's screen (gratings, Gabors, flashes, images, the two-sided contrast task) and the mouse's pupil, running speed, licks and rewards.
- **Arrange the windows as you like.** The 3D view, traces, timeline, stimulus, behaviour and Python are windows in a dock: drag the splitters between them to resize; drag a window's tab onto another window to put it beside, above or below it, or into it as a tab (like browser tabs, so one window can take the whole space); **⧉** floats a window to move and resize it freely over the others (**⇲** puts it back); **⛶** makes a window fill the page. Close a window with its ✕ and get it back from **Windows ▾** at the top, which also has two standard arrangements. The arrangement is kept in the browser and saved with presets.
- **Channel selection, in both views.** All channels, one probe, one brain area, one channel or a custom set (click dots in 3D or tick them in a list). The 3D view and the traces can share a selection or keep their own.
- **Timeline and bookmarks.** A whole-session timeline with stimulus blocks, running speed and population rate. Click or drag to move, scroll to zoom. Bookmark moments with **B** and jump back to them.
- **Playback.** Play at 0.05× to 5×, jump to the next stimulus onset, image change, reward, lick, session part or bookmark, or type a time to go to.
- **Python in the browser (website).** The **Python** button opens a console where the open session is ready to analyse with numpy, pandas, matplotlib, scipy and scikit-learn, without installing anything. Eight ready-made examples (firing rates by area, a raster, stimulus responses, running vs firing, LFP spectrum, choice decoding, finding population bursts) are a starting point, and code can move the time cursor, add bookmarks and select areas. See [Python in the browser](#python-in-the-browser).
- **Lots of settings.** Brain and area opacity, per-area colour and visibility, dot sizes, a cut plane, colour map, brightness, time resolution, a quality filter for neurons, trace window, LFP filter band, which rows to show, row height and more. Save and load everything as a JSON **preset**.
- **Runs anywhere you can open a browser.** The server can run on your laptop or on a home server; any device that can reach it opens the page. It works fully offline once the data is cached (brain meshes included).

## Use it on the website (no install)

**https://thepotatosensei.github.io/3D-brain-probe-visualizer/**

The website is only the viewer: your browser reads the recordings straight from the [DANDI archive](https://dandiarchive.org) and keeps what you choose on your own device.

- **Session info and behaviour:** read from the session file when you open a session (a few MB).
- **Spike times:** downloaded when you choose them, with several parallel readers, and stored on your device, so the next visit is instant. While they arrive, the glow and firing-rate rows fill in.
- **LFP:** stored for the probes, times and channels you choose; anything else is streamed from the files, only the seconds you are looking at.
- **Cache tab:** shows what is stored and deletes it, per session or in bulk.

It works on phones and tablets too. LFP needs an internet connection; spikes and session info work offline once stored. The site rebuilds itself from this repository on every push (see `.github/workflows/website.yml`), including the Allen brain meshes, which GitHub's build machines download from the Allen Institute.

## Python in the browser

On the website, **Show → Python** (over the 3D view) or **Windows ▾ → Python** opens a console window (under the traces at first; it can be moved like the other windows). Python runs in your browser with [Pyodide](https://pyodide.org) (downloaded from its CDN the first time, about 25 MB, then kept by the browser). Nothing is sent anywhere. Shift+Enter runs a cell, ↑/↓ go through earlier cells, **Examples** inserts and runs a ready-made analysis, and **Stop** restarts Python, which also clears its variables.

These are ready in every cell:

| Name | What it is |
| --- | --- |
| `session.units` | one row per neuron: probe, peak channel, area, `good` (passes the quality filter), average `rate`, depth and position, quality metrics |
| `session.channels`, `session.probes`, `session.parts` | channels with areas and positions; probes (and whether they have LFP); the parts of the session |
| `session.running`, `session.pupil`, `session.events` | running speed (cm/s), pupil size, and arrays of stimulus onsets, licks, rewards… |
| `await session.spikes(units, t0, t1)` | `{unit id: spike times}`; needs the spike times on the device ("What to download") |
| `await session.lfp(probe, t0, t1, channels)` | LFP in µV (`.t`, `.data` channels × samples, `.channels`, `.fs`), up to 120 s per call |
| `await session.stimulus()`, `await session.trials()` | stimulus tables as DataFrames; the wheel task's trials (contrasts, choice, feedback) |
| `viewer.time`, `viewer.window` | the time cursor and trace window when the cell started |
| `viewer.goto(t)`, `viewer.bookmark(t, "note")`, `viewer.select_area("CA1")` | control the viewer |
| `bin_spikes(spikes, t0, t1, dt)`, `psth(times, events, window, dt)` | helpers; `np`, `pd`, `plt` are imported |

Other Pyodide packages (scipy, scikit-learn, statsmodels…) load when a cell imports them. Figures appear when the cell finishes (or at `plt.show()`) and can be saved as PNG. `guide()` prints this list. Python in the browser is 32-bit: very large arrays (hundreds of MB) do not fit, and some functions need data in pieces (the LFP example computes spectra one channel at a time). The code is in `web/js/python/` (`brainviz.py` is the `session`/`viewer` module, `examples.js` the examples). The Python server version does not have the console, since there you can use Python directly.

## Quick start with the Python server (demo, no Allen data)

```bash
git clone https://github.com/ThePotatoSensei/3D-brain-probe-visualizer.git
cd 3D-brain-probe-visualizer
pip install -e .
brainviz
```

Open <http://localhost:8765>, choose **Demo** and click a session. It downloads and opens by itself.

## With real Allen data

AllenSDK pins old versions of numpy and pandas, so give it its own environment with **Python 3.9–3.11**:

```bash
conda create -n brainviz python=3.10
conda activate brainviz
pip install -e ".[allen]"
brainviz
```

The Python server offers the demo, Visual Coding and Visual Behavior datasets (the other datasets and the "What to download" window are website features). The first time you open Visual Coding or Visual Behavior, the session tables are downloaded (internet needed). After that, everything you have downloaded works offline.

Allen files are large (gigabytes per session, and each probe's LFP file adds more), so the first open of a session takes a while. AllenSDK always fetches whole files, which is why there is a wait at all. The page shows progress, and LFP is only fetched for the probes you actually look at.

## Running on a home server

```bash
brainviz --host 0.0.0.0 --port 8765 --cache /path/to/big/disk/brainviz
```

Then open `http://<server-address>:8765` from any device on your network (or through a VPN such as Tailscale). There is no login, so do not expose the port to the open internet.

| Option | Default | Meaning |
| --- | --- | --- |
| `--host` | `127.0.0.1` | Address to listen on. `0.0.0.0` makes it reachable from other devices. |
| `--port` | `8765` | Port. |
| `--cache` | `$BRAINVIZ_CACHE` or `~/.brainviz` | Folder for downloaded data and meshes. |

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| Space | Play / pause |
| B | Bookmark the current moment |
| ← / → | Step 10% of the trace window (Shift: a whole window) |
| [ / ] | Previous / next event of the chosen kind |
| Ctrl/⌘ + scroll on traces | Zoom the trace window |

## How it works

```
Allen data (S3 / warehouse)
        │  download on request (AllenSDK)
        ▼
Local cache folder  ◄──►  Python server (FastAPI)  ◄──►  Web page (three.js + uPlot)
 one entry per piece       lists, downloads, deletes        session picker, cache manager,
 sizes, bulk delete        computes small arrays:           3D brain, trace panel, timeline
                           LFP slices, firing rates,
                           band power, meshes
```

- `server/brainviz/` is the Python package.
  - `datasets/` holds one adapter per dataset (`demo.py`, `visual_coding.py`, `visual_behavior.py`) behind a shared interface (`base.py`).
  - `views.py` turns a session into what the page draws.
  - `cache.py` tracks downloaded pieces.
  - `app.py` is the API.
- LFP is read straight from the NWB files with h5py, one time slice at a time. AllenSDK's own `get_lfp()` loads a whole probe (several GB) into memory.
- `web/` is the page: plain ES modules with no build step. three.js and uPlot are vendored in `web/vendor/` so the page works offline.
- The page only receives small, processed arrays. Raw data stays on the server.

### API

| Endpoint | What it returns |
| --- | --- |
| `GET /api/status` | Datasets and whether they are available |
| `GET /api/datasets/{ds}/sessions` | Session list |
| `GET /api/datasets/{ds}/sessions/{id}/pieces` | Downloadable pieces and whether each is cached |
| `POST /api/datasets/{ds}/sessions/{id}/download` | Starts a background download (`{"pieces": [...]}`) |
| `GET /api/jobs/{job}` | Download progress |
| `GET /api/cache` · `POST /api/cache/delete` | Cache contents with sizes · delete pieces or sessions |
| `GET …/meta` | Probes, channels with CCF coordinates, units, areas |
| `GET …/overview` | Whole-session timeline data |
| `GET …/traces?t0&t1&lfp&areas&band` | Trace rows for a time window |
| `GET …/activity?t0&t1&bin&mode&band` | Channel × time and unit × time matrices for the 3D glow |
| `GET /api/datasets/{ds}/meshes?areas=` | Brain and area meshes (CCF µm) |

## Development

```bash
pip install -e ".[dev]"
pytest
```

The tests run the whole API on the demo dataset, and check the Allen table and LFP parsing against fake tables and a fake NWB-layout file, so they need neither AllenSDK nor internet.

## Two ways to run it

The page talks to one of two backends with the same calls, chosen automatically:

- **Website (browser backend):** `web/js/browser/` reads NWB files from DANDI with [h5wasm](https://github.com/usnistgov/h5wasm) in Web Workers, stores spikes in the browser's private file system, and does the filtering and binning in JavaScript.
- **Python server:** `brainviz` serves the page and uses AllenSDK and the local cache folder.

When the page is served by the Python server it uses it; otherwise it runs fully in the browser. Force one with `?backend=browser` or `?backend=server`.

## Status and next steps

The demo dataset is tested end to end in both backends. The website has been used with live DANDI sessions from Visual Coding, Steinmetz 2019, OpenScope and the IBL Brain-Wide Map; its automated tests run against a local copy of the archive API with files built in each dataset's layout. The Python server's Allen adapters have not yet been run against live Allen downloads.

Planned next:

- IBL LFP, streamed from the large raw files.
- Several sessions or mice in the same brain.
- Screenshot and video export.

## Credits

Data: [Allen Institute](https://alleninstitute.org/) (Brain Observatory, OpenScope; atlas meshes from the Allen CCF), Steinmetz et al. 2019, and the [International Brain Laboratory](https://www.internationalbrainlab.com/), all through the [DANDI archive](https://dandiarchive.org); the Python server uses the [AllenSDK](https://github.com/AllenInstitute/AllenSDK). NWB reading in the browser: [h5wasm](https://github.com/usnistgov/h5wasm). Window docking: [dockview](https://github.com/dockview/dockview) (MIT, `web/vendor/dockview`). Python in the browser: [Pyodide](https://pyodide.org) (MPL-2.0), loaded from its CDN. 3D: [three.js](https://threejs.org/) (MIT). Plots: [uPlot](https://github.com/leeoniya/uPlot) (MIT).

## Privacy and usage counting

The website can count how much it is used with [GoatCounter](https://www.goatcounter.com), a privacy-friendly counter without cookies or personal identifiers. It counts one visit per page load and, at most once per visit, which features were used: opening a session (which dataset, not which session), downloading LFP, turning on the spectrogram, the stimulus screen or the behaviour window, opening the Python window, saving or loading a preset, copying diagnostics. It does not record which sessions, channels or times anyone looks at, and the data people download goes straight from DANDI to their device. The website counts at https://brainprobe.goatcounter.com (the site name is set in `.github/workflows/website.yml`; a repository variable `GOATCOUNTER_CODE` overrides it). Local copies and the Python server never count anything.

## License

MIT, see [LICENSE](LICENSE). The bundled libraries in `web/vendor` keep their own licenses (three.js and uPlot: MIT; h5wasm: NIST software statement), included next to each one.
