"""End-to-end API tests on the synthetic demo dataset (no internet needed)."""

import time

import numpy as np
import pytest
from fastapi.testclient import TestClient

from brainviz.app import create_app
from brainviz.encode import dec


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    return TestClient(create_app(tmp_path_factory.mktemp("cache")))


def wait(client, job_id, timeout=60):
    t0 = time.time()
    while time.time() - t0 < timeout:
        j = client.get(f"/api/jobs/{job_id}").json()
        if j["status"] in ("done", "error"):
            return j
        time.sleep(0.1)
    raise TimeoutError(job_id)


def test_status_lists_three_datasets(client):
    keys = [d["key"] for d in client.get("/api/status").json()["datasets"]]
    assert keys == ["demo", "visual_coding", "visual_behavior"]


def test_open_requires_download(client):
    r = client.get("/api/datasets/demo/sessions/1002/meta")
    assert r.status_code == 409
    assert r.json()["piece"] == "session"


def test_download_open_and_query(client):
    pieces = client.get("/api/datasets/demo/sessions/1001/pieces").json()["pieces"]
    assert pieces[0]["key"] == "session" and not pieces[0]["cached"]
    lfp_keys = [p["key"] for p in pieces if p["kind"] == "lfp"]

    # session + only the first probe's LFP
    job = client.post("/api/datasets/demo/sessions/1001/download", json={"pieces": ["session", lfp_keys[0]]}).json()
    assert wait(client, job["job_id"])["status"] == "done"

    meta = client.get("/api/datasets/demo/sessions/1001/meta").json()
    assert len(meta["probes"]) == 3
    assert [p["lfp"] for p in meta["probes"]] == [True, False, False]
    ch = meta["channels"]
    assert len(ch["ids"]) == len(ch["areas"]) == len(ch["ap"])
    assert "CA1" in meta["areas"]
    assert meta["has_pupil"]

    # traces: LFP from a downloaded probe and a missing one
    pa, pb = meta["probes"][0]["id"], meta["probes"][1]["id"]
    ca1 = next(c for c, p, a in zip(ch["ids"], ch["probe_ids"], ch["areas"]) if p == pa and a == "CA1")
    other = next(c for c, p in zip(ch["ids"], ch["probe_ids"]) if p == pb)
    tr = client.get("/api/datasets/demo/sessions/1001/traces",
                    params={"t0": 100, "t1": 102, "lfp": f"{ca1},{other}", "areas": "CA1", "band": "theta"}).json()
    assert [x["channel_id"] for x in tr["lfp"]] == [ca1]
    assert tr["missing"] and tr["missing"][0]["piece"] == f"lfp_{pb}"
    y = dec(tr["lfp"][0]["y"])
    assert np.isfinite(y).all() and np.abs(y).max() < 2  # mV
    assert dec(tr["pop"][0]["y"]).mean() > 0
    assert len(dec(tr["running"]["t"])) > 100

    # spectrogram and ripples for an LFP channel
    tr = client.get("/api/datasets/demo/sessions/1001/traces",
                    params={"t0": 100, "t1": 104, "lfp": ca1, "spectro": ca1}).json()
    sp = tr["spectro"][0]
    db = dec(sp["db"])
    assert sp["channel_id"] == ca1 and len(dec(sp["t"])) * len(dec(sp["f"])) == len(db) and np.isfinite(db).all()
    assert dec(sp["f"]).max() <= 301 and isinstance(sp["ripples"], list)

    # spikes of the neurons on a channel, for the per-channel trace rows
    busy = max(set(meta["units"]["channel_ids"]), key=meta["units"]["channel_ids"].count)
    tr = client.get("/api/datasets/demo/sessions/1001/traces",
                    params={"t0": 100, "t1": 110, "spike_channels": busy, "good_only": False}).json()
    cs = tr["channel_spikes"][0]
    assert cs["channel_id"] == busy and len(cs["unit_ids"]) >= 1
    times = dec(cs["times"])
    assert len(cs["offsets"]) == len(cs["unit_ids"]) + 1 and cs["offsets"][-1] == len(times)
    assert ((times >= 100) & (times < 110)).all()

    # activity matrices for the 3D glow
    a = client.get("/api/datasets/demo/sessions/1001/activity", params={"t0": 100, "t1": 104, "bin": 0.02}).json()
    m = dec(a["channel_values"])
    assert m.shape == (len(ch["ids"]), 200)
    assert dec(a["unit_rates"]).shape[0] == len(meta["units"]["ids"])
    a = client.get("/api/datasets/demo/sessions/1001/activity",
                   params={"t0": 100, "t1": 104, "mode": "lfp", "band": "ripple"}).json()
    assert a["missing"]  # probes B and C have no LFP yet

    ov = client.get("/api/datasets/demo/sessions/1001/overview").json()
    assert len(dec(ov["t"])) == 2000 and ov["epochs"][1]["name"] == "flashes"


def test_download_skips_cached_and_joins_running(client):
    # session 1001 is cached by the previous test: nothing to start
    r = client.post("/api/datasets/demo/sessions/1001/download", json={"pieces": ["session"]}).json()
    assert r == {"job_id": None, "cached": True}
    # the same piece requested twice while it runs: one job
    a = client.post("/api/datasets/demo/sessions/1002/download", json={"pieces": ["session"]}).json()
    b = client.post("/api/datasets/demo/sessions/1002/download", json={"pieces": ["session"]}).json()
    assert a["job_id"] and a["job_id"] == b["job_id"]
    assert wait(client, a["job_id"])["status"] == "done"


def test_meshes(client):
    r = client.get("/api/datasets/demo/meshes", params={"areas": "CA1,grey,VISp,NOPE"}).json()
    acr = [m["acronym"] for m in r["meshes"]]
    assert acr == ["root", "CA1", "VISp"]
    assert [m["acronym"] for m in r["missing"]] == ["NOPE"]
    v = dec(r["meshes"][0]["vertices"])
    assert v.shape[1] == 3 and v[:, 0].max() > 10000  # CCF µm


def test_cache_listing_and_delete(client):
    entries = client.get("/api/cache").json()["entries"]
    keys = {e["key"] for e in entries}
    assert "demo/1001/session" in keys
    lfp = next(k for k in keys if "/lfp_" in k)
    assert client.post("/api/cache/delete", json={"keys": [lfp]}).json()["removed"] == [lfp]
    meta = client.get("/api/datasets/demo/sessions/1001/meta").json()
    assert not any(p["lfp"] for p in meta["probes"])
    # deleting a whole session removes every piece
    client.post("/api/cache/delete", json={"keys": ["demo/1001"]})
    assert client.get("/api/datasets/demo/sessions/1001/meta").status_code == 409
    assert not [e for e in client.get("/api/cache").json()["entries"] if e["session_id"] == "1001"]


def test_bad_requests(client):
    assert client.post("/api/datasets/demo/sessions/1001/download", json={"pieces": ["nope"]}).status_code == 400
    assert client.get("/api/datasets/nope/sessions").status_code == 404
    assert client.get("/api/datasets/demo/sessions/1001/activity",
                      params={"t0": 0, "t1": 500}).status_code == 400


def test_page_is_served(client):
    r = client.get("/")
    assert r.status_code == 200 and "Brain Probe Visualizer" in r.text
    assert client.get("/vendor/three/three.module.js").status_code == 200
