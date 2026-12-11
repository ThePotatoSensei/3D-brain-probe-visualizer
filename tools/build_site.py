"""Build the static website (GitHub Pages) from web/.

    python tools/build_site.py --out _site [--atlas] [--atlas-cache .atlas-cache]

- copies the web page,
- exports the demo sessions as static files (the browser synthesises their LFP),
- with --atlas, downloads Allen CCF 2017 brain meshes for the areas that
  Neuropixels probes record from and stores them as compact binary files.
  This needs internet access to the Allen Institute servers (GitHub's build
  machines have it).
"""

from __future__ import annotations

import argparse
import re
import os
import json
import shutil
import struct
import sys
import urllib.request
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

from brainviz.datasets.demo import DURATION, SESSIONS, DemoModel  # noqa: E402
from brainviz.meshes import DEMO_AREAS, DemoMeshes  # noqa: E402

STRUCTURE_GRAPH = "http://api.brain-map.org/api/v2/structure_graph_download/1.json"
MESH_URL = "http://download.alleninstitute.org/informatics-archive/current-release/mouse_ccf/annotation/ccf_2017/structure_meshes/{id}.obj"

# Areas recorded in the Allen Visual Coding / Visual Behavior Neuropixels datasets (and neighbours).
ATLAS_AREAS = """
VISp VISl VISrl VISal VISpm VISam VISli VISpl VISpor VISa VISmma VISmmp VIS
CA1 CA2 CA3 DG SUB ProS POST PRE PAR HPF ENTl ENTm
LGd LGv LP PO POL LD LH MGd MGv MGm SGN Eth IGL IntG VPM VPL RT PF CL CM MD PVT RE TH SPFp
APN MB SCig SCiw SCop SCsg SCzo SCdg SCdw NOT OP PPT MRN NB PIL ZI HY SNr SNc VTA PAG RPF
ACAd ACAv MOs MOp SSp-bfd SSp-tr SSp-ll SSs RSPagl RSPd RSPv ORBl ORBm PL ILA AUDp AUDd AUDv TEa ECT PERI
CP LS ACB OT BST GPe
""".split()


def write_mesh(path: Path, vertices: np.ndarray, faces: np.ndarray):
    v = np.ascontiguousarray(vertices, dtype="<f4").reshape(-1, 3)
    f = np.ascontiguousarray(faces, dtype="<u4").reshape(-1, 3)
    with open(path, "wb") as fh:
        fh.write(struct.pack("<II", len(v), len(f)))
        fh.write(v.tobytes())
        fh.write(f.tobytes())


def tolist(a):
    return [None if (isinstance(x, float) and not np.isfinite(x)) else x for x in np.asarray(a).tolist()]


# ---------------------------------------------------------------------- demo
def build_demo(out: Path):
    demo_dir = out / "demo"
    demo_dir.mkdir(parents=True, exist_ok=True)
    index = []
    for sid, meta in SESSIONS.items():
        m = DemoModel(sid)
        spikes = m.generate_spikes()
        ids = m.units.ids
        counts = np.array([len(spikes[int(u)]) for u in ids], dtype=np.int64)
        times = np.concatenate([spikes[int(u)] for u in ids]).astype("<f4") if len(ids) else np.zeros(0, "<f4")
        d = demo_dir / sid
        d.mkdir(exist_ok=True)
        times.tofile(d / "spikes.f32")

        weights = []
        for pi in range(len(m.probes)):
            _sel, w = m._weights(pi)
            weights.append({k: (np.asarray(v).tolist()) for k, v in w.items()})

        ch = m.channels
        st = m.stimulus
        tables = []
        for e in st.epochs:
            if e["name"] == "spontaneous":
                tables.append({"table": "spontaneous", "starts": [e["start"]], "stops": [e["stop"]], "names": ["spontaneous"], "is_change": None, "omitted": None})
        for name in sorted(set(st.names) if m.kind == "vc" else ["change_detection"]):
            if m.kind == "vc":
                sel = [i for i, n in enumerate(st.names) if n == name]
            else:
                sel = list(range(len(st.names)))
            tables.append({
                "table": name,
                "starts": st.starts[sel].tolist(), "stops": st.stops[sel].tolist(),
                "names": [st.names[i] for i in sel],
                "is_change": st.is_change[sel].astype(bool).tolist(), "omitted": None,
            })
        info = {
            "description": meta["label"],
            "start_time": "",
            "duration": DURATION,
            "channels": {
                "ids": ch.ids.tolist(), "probe_ids": ch.probe_ids.tolist(),
                "ap": tolist(ch.ap), "dv": tolist(ch.dv), "lr": tolist(ch.lr),
                "areas": ch.areas, "vertical": (ch.depth_index * 40.0).tolist(),
                "group_names": [next(p["name"] for p in m.probes if p["id"] == pid) for pid in ch.probe_ids],
            },
            "units": {
                "ids": ids.tolist(), "peak_channel_id": m.units.channel_ids.tolist(),
                "isi_violations": tolist(m.units.isi_violations), "presence_ratio": tolist(m.units.presence_ratio),
                "amplitude_cutoff": tolist(m.units.amplitude_cutoff),
                "spike_index": np.cumsum(counts).tolist(), "spike_total": int(counts.sum()),
            },
            "running": {"t": np.round(m.run_t, 4).tolist(), "v": np.round(m.run_v, 3).tolist()},
            "pupil": {"t": np.round(m.pupil_t, 4).tolist(), "d": np.round(m.pupil_d, 3).tolist()},
            "licks": m.events.get("licks", np.zeros(0)).tolist() or None,
            "rewards": m.events.get("rewards", np.zeros(0)).tolist() or None,
            "stimulus": tables,
            "demo": {
                "seed": int(sid), "duration": DURATION,
                "probe_names": [p["name"] for p in m.probes],
                "weights": weights,
                "ripples": m.ripples.tolist(), "ripple_amp": m.ripple_amp.tolist(), "ripple_phase": m.ripple_phase.tolist(),
                "onsets": st.starts.tolist(), "onset_change": st.is_change.astype(bool).tolist(),
                "run_t": np.round(m.run_t, 4).tolist(), "run_v": np.round(m.run_v, 3).tolist(),
            },
        }
        (d / "session.json").write_text(json.dumps(info, separators=(",", ":")))
        index.append({
            "id": sid, "label": meta["label"], "session_type": meta["session_type"], "genotype": "synthetic",
            "areas": sorted({a for a in ch.areas if a}), "n_probes": len(m.probes), "n_units": int(len(ids)),
            "duration": DURATION,
        })
        print(f"demo {sid}: {len(ids)} units, {counts.sum()} spikes")
    (demo_dir / "index.json").write_text(json.dumps(index, indent=1))

    mesh_dir = demo_dir / "meshes"
    mesh_dir.mkdir(exist_ok=True)
    prov = DemoMeshes()
    idx = {}
    for acr in ["root", *DEMO_AREAS]:
        mm = prov.root() if acr == "root" else prov.area(acr)
        write_mesh(mesh_dir / f"{acr}.bin", mm["vertices"], mm["faces"])
        idx[acr] = {"acronym": acr, "name": mm["name"], "color": [int(c) for c in mm["color"]], "file": f"{acr}.bin"}
    (mesh_dir / "index.json").write_text(json.dumps(idx, indent=1))


# ---------------------------------------------------------------------- atlas
def fetch(url: str, cache: Path) -> bytes:
    cache.parent.mkdir(parents=True, exist_ok=True)
    if cache.exists() and cache.stat().st_size > 0:
        return cache.read_bytes()
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    cache.write_bytes(data)
    return data


def parse_obj(text: str):
    verts, faces = [], []
    for line in text.splitlines():
        if line.startswith("v "):
            verts.append([float(x) for x in line.split()[1:4]])
        elif line.startswith("f "):
            faces.append([int(p.split("/")[0]) - 1 for p in line.split()[1:4]])
    return np.array(verts, np.float32), np.array(faces, np.uint32)


def build_atlas(out: Path, cache: Path):
    tree = json.loads(fetch(STRUCTURE_GRAPH, cache / "structure_graph.json"))
    by_acr = {}

    def walk(node):
        by_acr[node["acronym"]] = node
        for c in node.get("children", []):
            walk(c)

    for root in tree["msg"]:
        walk(root)
    atlas = out / "atlas"
    atlas.mkdir(parents=True, exist_ok=True)
    index = {}
    for acr in ["root", *ATLAS_AREAS]:
        node = by_acr.get(acr)
        if not node:
            print(f"atlas: no structure {acr}")
            continue
        sid = node["id"]
        try:
            text = fetch(MESH_URL.format(id=sid), cache / f"{sid}.obj").decode()
        except Exception as e:  # noqa: BLE001 - keep building without this area
            print(f"atlas: mesh {acr} ({sid}) failed: {e}")
            continue
        v, f = parse_obj(text)
        if not len(v):
            continue
        write_mesh(atlas / f"{sid}.bin", v, f)
        hexc = node.get("color_hex_triplet", "AAAAAA")
        index[acr] = {
            "acronym": acr, "name": node.get("name", acr),
            "color": [int(hexc[i : i + 2], 16) for i in (0, 2, 4)],
            "file": f"{sid}.bin",
        }
        print(f"atlas: {acr} {len(v)} vertices")
    (atlas / "index.json").write_text(json.dumps(index, indent=1))


def add_goatcounter(out: Path, code: str):
    """Put the GoatCounter script in the website's page (only when a site name is given)."""
    if not code:
        return
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,49}", code):
        raise SystemExit(f"GoatCounter site name looks wrong: {code!r}")
    page = out / "index.html"
    tag = ('<script>window.goatcounter = { no_onload: true };</script>\n'
           f'  <script data-goatcounter="https://{code}.goatcounter.com/count" async src="https://gc.zgo.at/count.js"></script>\n')
    html = page.read_text()
    page.write_text(html.replace("</head>", f"  {tag}</head>", 1))
    print(f"usage counting on: https://{code}.goatcounter.com")


def stamp_versions(out: Path):
    """Add ?v=<build> to every script and style URL, so browsers load a new build at once
    instead of reusing cached files (GitHub Pages lets them keep files for 10 minutes)."""
    import hashlib
    ver = os.environ.get("GITHUB_SHA", "")[:10]
    if not ver:
        h = hashlib.sha1()
        for f in sorted((ROOT / "web").rglob("*")):
            if f.is_file() and f.suffix in (".js", ".css", ".html"):
                h.update(f.read_bytes())
        ver = h.hexdigest()[:10]
    spec = re.compile(r"""((?:\bfrom|\bimport)\s*\(?\s*)(["'])(\.{1,2}/[^"'?]+\.js)\2""")
    for f in (out / "js").rglob("*.js"):
        f.write_text(spec.sub(lambda m: f"{m.group(1)}{m.group(2)}{m.group(3)}?v={ver}{m.group(2)}", f.read_text()))
    page = out / "index.html"
    html = page.read_text()
    for a in ('src="js/main.js"', 'href="css/app.css"'):
        html = html.replace(a, a[:-1] + f'?v={ver}"')
    page.write_text(html)
    print(f"script version: {ver}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="_site")
    ap.add_argument("--atlas", action="store_true", help="download Allen CCF meshes (needs internet)")
    ap.add_argument("--atlas-cache", default=".atlas-cache")
    ap.add_argument("--goatcounter", default=os.environ.get("GOATCOUNTER_CODE", ""),
                    help="GoatCounter site name: count visits on the website (default: $GOATCOUNTER_CODE, empty = off)")
    args = ap.parse_args()
    out = Path(args.out)
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(ROOT / "web", out)
    (out / ".nojekyll").write_text("")
    stamp_versions(out)
    add_goatcounter(out, args.goatcounter.strip())
    build_demo(out)
    if args.atlas:
        build_atlas(out, Path(args.atlas_cache))
    print(f"site written to {out}")


if __name__ == "__main__":
    main()
