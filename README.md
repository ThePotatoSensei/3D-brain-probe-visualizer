# 3D brain probe visualizer

A web page for exploring Allen Institute Neuropixels recordings. A translucent 3D mouse brain shows where every probe, recording channel and neuron sits, and they light up with activity while the classic stacked traces play alongside, all on one shared time cursor.

![The viewer during a sharp-wave ripple: CA1 lights up in 3D while the traces show the ripple, the population burst and the still mouse](docs/screenshot.png)

*Demo session at a sharp-wave ripple: the CA1 channels glow in 3D at the moment the pyramidal-layer LFP shows the ripple and the CA1 population rate spikes.*

## What it does

- **Several datasets, plus an offline demo.** Switch between [Visual Coding – Neuropixels](https://portal.brain-map.org/explore/circuits/visual-coding-neuropixels) and [Visual Behavior – Neuropixels](https://portal.brain-map.org/explore/circuits/visual-behavior-neuropixels) at the top; under **More datasets** (website):
  - **Functional Connectivity** – the Visual Coding functional-connectivity stimulus set ([DANDI 000022](https://dandiarchive.org/dandiset/000022)).
  - **Steinmetz 2019** – "Distributed coding of choice, action and engagement across the mouse brain" ([DANDI 000017](https://dandiarchive.org/dandiset/000017)): ~30,000 neurons in 42 regions during a left/right contrast task. Spikes, wheel, pupil, licks, trials; these files have no LFP.
  - **OpenScope** – Allen OpenScope Neuropixels projects: Predictive Processing ([001637](https://dandiarchive.org/dandiset/001637)), Cross-Species V2 ([001568](https://dandiarchive.org/dandiset/001568)), Psycode ([001417](https://dandiarchive.org/dandiset/001417)).
  The **Demo** dataset is synthetic and works without internet, so every feature can be tried right away.
- **One click to open.** Click a session: if it is not on your computer yet, its session file (spikes, running, pupil, stimuli) downloads with a progress bar and the session opens by itself. Each probe's LFP file downloads the first time you look at that probe's traces or switch the glow to LFP (this can be turned off in Settings). Everything is stored in a local cache, so the next time it opens instantly.
- **Cache manager.** See the size of every downloaded piece and delete pieces or whole sessions one by one or in bulk.
- **3D brain.** Brain and brain-area meshes from the Allen CCF atlas, with probe shafts, channels and neurons (units) placed at their atlas coordinates. Channels light up by **spike rate** (default) or **LFP band power** (theta, gamma, ripple, …). The channels shown in the trace panel are marked in white.
- **Trace panel.** LFP of the chosen channels, population firing rate per area, running speed, pupil diameter, visual stimulation ON/OFF and, for Visual Behavior, licks, rewards and image changes. Each row has a scale bar.
- **Channel selection, in both views.** All channels, one probe, one brain area, one channel or a custom set (click dots in 3D or tick them in a list). The 3D view and the traces can share a selection or keep their own.
- **Timeline and bookmarks.** A whole-session timeline with stimulus blocks, running speed and population rate. Click or drag to move, scroll to zoom. Bookmark moments with **B** and jump back to them.
- **Playback.** Play at 0.05× to 5×, or jump to the next stimulus onset, image change, reward, lick, stimulus block or bookmark.
- **Lots of settings.** Brain and area opacity, per-area colour and visibility, dot sizes, a cut plane, colour map, brightness, time resolution, a quality filter for neurons, trace window, LFP filter band, which rows to show, row height and more. Save and load everything as a JSON **preset**.
- **Runs anywhere you can open a browser.** The server can run on your laptop or on a home server; any device that can reach it opens the page. It works fully offline once the data is cached (brain meshes included).

## Use it on the website (no install)

**https://thepotatosensei.github.io/3D-brain-probe-visualizer/**

The website is only the viewer: your browser reads the Allen recordings straight from the [DANDI archive](https://dandiarchive.org) (Visual Behavior – Neuropixels, dandiset 000713, and Visual Coding – Neuropixels, dandiset 000021) and keeps what you download on your own device.

- **Session info and behaviour:** read from the session file in a few seconds (a few MB).
- **Spike times:** download in the background with several parallel readers and are stored on your device, so the next visit is instant. While they arrive, the glow and firing-rate rows fill in.
- **LFP:** streamed from the probe files, only the seconds you are looking at.
- **Cache tab:** shows what is stored and deletes it, per session or in bulk.

It works on phones and tablets too. LFP needs an internet connection; spikes and session info work offline once stored. The site rebuilds itself from this repository on every push (see `.github/workflows/website.yml`), including the Allen brain meshes, which GitHub's build machines download from the Allen Institute.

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

The first time you open the Visual Coding or Visual Behavior tab, the session tables are downloaded (internet needed). After that, everything you have downloaded works offline.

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

When the page is served by the Python server it uses it; otherwise it runs fully in the browser. Force one with `?backend=browser` or `?backend=server`. `web/dandi-test/` is the streaming test page used to check the approach.

## Status and next steps

This is the first version. The demo dataset is tested end to end in both backends. The streaming test page was run against real Visual Behavior files on DANDI (session file opened in 1.7 s, 2 s of LFP in 0.3 s once playing). The website's DANDI path is tested against a local copy of the archive API with files in the same layout, but **not yet against live DANDI sessions**, and the Python server's Allen adapters have not yet been run against live Allen downloads. Expect some fixes on first use with real sessions.

Planned next:

- Download only a time range or a set of channels, by streaming slices of the NWB files instead of downloading whole files.
- A ripple detector to jump between sharp-wave ripples.
- Several sessions or mice in the same brain.
- A panel showing the image or grating the mouse saw.
- Screenshot and video export.

## Credits

Data and atlas: [Allen Institute for Brain Science](https://alleninstitute.org/), through the [AllenSDK](https://github.com/AllenInstitute/AllenSDK). 3D: [three.js](https://threejs.org/) (MIT). Plots: [uPlot](https://github.com/leeoniya/uPlot) (MIT).

## Privacy and usage counting

The website can count how much it is used with [GoatCounter](https://www.goatcounter.com), a privacy-friendly counter without cookies or personal identifiers. It counts one visit per page load and, at most once per visit, which features were used: opening a Visual Coding / Visual Behavior / demo session, downloading LFP, turning on the spectrogram or the stimulus screen, moving the traces, saving or loading a preset, copying diagnostics. It does not record which sessions, channels or times anyone looks at, and the data people download goes straight from DANDI to their device. The website counts at https://brainprobe.goatcounter.com (the site name is set in `.github/workflows/website.yml`; a repository variable `GOATCOUNTER_CODE` overrides it). Local copies and the Python server never count anything.

## License

MIT, see [LICENSE](LICENSE). The bundled libraries in `web/vendor` keep their own licenses (three.js and uPlot: MIT; h5wasm: NIST software statement), included next to each one.
