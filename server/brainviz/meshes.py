"""Brain meshes in CCF coordinates (µm: AP, DV, LR).

- DemoMeshes: smooth stand-in shapes, generated locally (no download).
- AllenMeshes: real CCF 2017 structure meshes through AllenSDK, cached on
  disk as .npz so they work offline after the first load.
"""

from __future__ import annotations

import threading
from pathlib import Path

import numpy as np

# Areas never drawn as shells: too large or not real structures.
SKIP_AREAS = {"", "grey", "root", "nan", "None", "out of brain", "CTX", "HPF", "TH"}

# Allen CCF colours for areas used in the demo (from the structure tree).
DEMO_AREAS = {
    # acronym: (center AP, DV, LR), radii, colour
    "VISp": ((9300, 900, 8600), (1100, 500, 1400), (8, 133, 140)),
    "VISl": ((9300, 1100, 9900), (700, 450, 600), (40, 160, 170)),
    "CA1": ((8400, 2100, 8200), (1300, 300, 1500), (126, 208, 75)),
    "DG": ((8400, 2750, 8100), (1000, 280, 1200), (102, 168, 61)),
    "LGd": ((9300, 3200, 9800), (600, 400, 600), (255, 144, 159)),
    "LP": ((8000, 3450, 7600), (700, 380, 700), (255, 112, 128)),
}

# Main brain body as superellipsoids: (center, radii, exponent)
DEMO_ROOT_PARTS = [
    ((6600, 4100, 5700), (6400, 3700, 5400), 3.0),  # cerebrum + brainstem
    ((11300, 4300, 5700), (1500, 2600, 4200), 2.6),  # cerebellum
    ((900, 3700, 4800), (1000, 1300, 900), 2.2),  # olfactory bulb L
    ((900, 3700, 6600), (1000, 1300, 900), 2.2),  # olfactory bulb R
]


def superellipsoid(center, radii, p=2.0, n_u=64, n_v=40):
    """Vertices (AP, DV, LR) and triangle faces of |x/a|^p+|y/b|^p+|z/c|^p = 1."""
    e = 2.0 / p
    u = np.linspace(-np.pi, np.pi, n_u, endpoint=False)
    v = np.linspace(-np.pi / 2, np.pi / 2, n_v)
    U, V = np.meshgrid(u, v)

    def spow(x, k):
        return np.sign(x) * np.abs(x) ** k

    x = radii[0] * spow(np.cos(V), e) * spow(np.cos(U), e)
    z = radii[2] * spow(np.cos(V), e) * spow(np.sin(U), e)
    y = radii[1] * spow(np.sin(V), e)
    verts = np.stack([x + center[0], y + center[1], z + center[2]], axis=-1).reshape(-1, 3)
    faces = []
    for i in range(n_v - 1):
        for j in range(n_u):
            a = i * n_u + j
            b = i * n_u + (j + 1) % n_u
            c = (i + 1) * n_u + j
            d = (i + 1) * n_u + (j + 1) % n_u
            faces.append((a, c, b))
            faces.append((b, c, d))
    return verts.astype(np.float32), np.asarray(faces, dtype=np.uint32)


def merge(parts):
    verts, faces, off = [], [], 0
    for v, f in parts:
        verts.append(v)
        faces.append(f + off)
        off += len(v)
    return np.concatenate(verts), np.concatenate(faces)


def inside_superellipsoid(points, center, radii, p):
    q = np.abs((points - np.asarray(center)) / np.asarray(radii)) ** p
    return q.sum(axis=-1) <= 1.0


def demo_in_brain(points) -> np.ndarray:
    m = np.zeros(len(points), dtype=bool)
    for c, r, p in DEMO_ROOT_PARTS:
        m |= inside_superellipsoid(points, c, r, p)
    return m


class DemoMeshes:
    def root(self):
        v, f = merge([superellipsoid(c, r, p) for c, r, p in DEMO_ROOT_PARTS])
        return {"acronym": "root", "name": "Brain (demo shape)", "color": [170, 170, 170], "vertices": v, "faces": f}

    def area(self, acronym: str):
        if acronym not in DEMO_AREAS:
            return None
        c, r, col = DEMO_AREAS[acronym]
        v, f = superellipsoid(c, r, 2.2, n_u=48, n_v=28)
        return {"acronym": acronym, "name": acronym, "color": list(col), "vertices": v, "faces": f}


class AllenMeshes:
    """CCF 2017 meshes via AllenSDK's ReferenceSpaceCache (25 µm annotation)."""

    def __init__(self, cache_root: Path, registry):
        self.dir = Path(cache_root) / "atlas"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.registry = registry
        self._rsc = None
        self._tree = None
        self._lock = threading.Lock()

    def _space(self):
        if self._rsc is None:
            from allensdk.core.reference_space_cache import ReferenceSpaceCache

            self._rsc = ReferenceSpaceCache(
                resolution=25,
                reference_space_key="annotation/ccf_2017",
                manifest=str(self.dir / "manifest.json"),
            )
            self._tree = self._rsc.get_structure_tree(structure_graph_id=1)
        return self._rsc, self._tree

    def _structure(self, acronym):
        _, tree = self._space()
        try:
            return tree.get_structures_by_acronym([acronym])[0]
        except (KeyError, IndexError):
            return None

    def _mesh(self, structure, name):
        sid = int(structure["id"])
        npz = self.dir / "meshes_np" / f"{sid}.npz"
        with self._lock:
            if not npz.exists():
                rsc, _ = self._space()
                before = set((self.registry.root / "atlas").rglob("*"))
                vertices, _normals, faces, _fn = rsc.get_structure_mesh(sid)
                npz.parent.mkdir(parents=True, exist_ok=True)
                np.savez_compressed(
                    npz, vertices=np.asarray(vertices, np.float32), faces=np.asarray(faces, np.uint32)
                )
                after = set((self.registry.root / "atlas").rglob("*"))
                new = [str(p.relative_to(self.registry.root)) for p in after - before if p.is_file()]
                self.registry.add("atlas", "ccf2017", f"mesh_{sid}", f"Brain mesh · {name}", new)
            d = np.load(npz)
            return d["vertices"], d["faces"]

    def root(self):
        rsc, tree = self._space()
        s = tree.get_structures_by_id([997])[0]
        v, f = self._mesh(s, "root")
        return {"acronym": "root", "name": "Brain", "color": [170, 170, 170], "vertices": v, "faces": f}

    def area(self, acronym: str):
        s = self._structure(acronym)
        if s is None:
            return None
        v, f = self._mesh(s, acronym)
        return {
            "acronym": acronym,
            "name": s.get("name", acronym),
            "color": list(s.get("rgb_triplet", [200, 200, 200])),
            "vertices": v,
            "faces": f,
        }
