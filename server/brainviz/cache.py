"""Local cache registry.

Every downloaded piece (a session file, one probe's LFP file, ...) is recorded
with the files it produced, so the page can list sizes and delete pieces one
by one or in bulk. Files are attributed by comparing the dataset folder before
and after a download, which works whatever folder layout AllenSDK uses.
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path


def folder_files(root: Path) -> dict[str, int]:
    """Relative path -> size for every file under root."""
    out: dict[str, int] = {}
    if not root.exists():
        return out
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            p = Path(dirpath) / name
            try:
                out[str(p.relative_to(root))] = p.stat().st_size
            except OSError:
                pass
    return out


def folder_size(root: Path) -> int:
    return sum(folder_files(root).values())


class CacheRegistry:
    def __init__(self, cache_dir: Path):
        self.root = Path(cache_dir)
        self.path = self.root / "registry.json"
        self._lock = threading.RLock()
        self._data = {"entries": {}}
        if self.path.exists():
            try:
                self._data = json.loads(self.path.read_text())
            except (OSError, json.JSONDecodeError):
                self._data = {"entries": {}}

    @staticmethod
    def key(dataset: str, session_id, piece: str) -> str:
        return f"{dataset}/{session_id}/{piece}"

    def dataset_dir(self, dataset: str) -> Path:
        d = self.root / dataset
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _save(self):
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._data, indent=1))
        tmp.replace(self.path)

    def add(self, dataset: str, session_id, piece: str, label: str, files: list[str], extra=None):
        """files are paths relative to the cache root."""
        with self._lock:
            k = self.key(dataset, session_id, piece)
            old = self._data["entries"].get(k, {})
            merged = sorted(set(old.get("files", [])) | set(files))
            self._data["entries"][k] = {
                "dataset": dataset,
                "session_id": str(session_id),
                "piece": piece,
                "label": label,
                "files": merged,
                "downloaded_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                **(extra or {}),
            }
            self._save()

    def _entry_size(self, entry) -> tuple[int, bool]:
        total, present = 0, True
        for rel in entry.get("files", []):
            p = self.root / rel
            try:
                total += p.stat().st_size
            except OSError:
                present = False
        return total, present

    def get(self, dataset: str, session_id, piece: str):
        with self._lock:
            return self._data["entries"].get(self.key(dataset, session_id, piece))

    def is_cached(self, dataset: str, session_id, piece: str) -> bool:
        e = self.get(dataset, session_id, piece)
        if not e:
            return False
        _, present = self._entry_size(e)
        return present

    def files(self, dataset: str, session_id, piece: str) -> list[Path]:
        e = self.get(dataset, session_id, piece)
        return [self.root / f for f in e["files"]] if e else []

    def list(self) -> list[dict]:
        with self._lock:
            out = []
            for k, e in self._data["entries"].items():
                size, present = self._entry_size(e)
                out.append({**e, "key": k, "bytes": size, "present": present})
            return sorted(out, key=lambda e: (e["dataset"], e["session_id"], e["piece"]))

    def delete(self, keys: list[str]) -> list[str]:
        """Delete pieces by key; also accepts 'dataset/session' to drop a whole session."""
        removed = []
        with self._lock:
            entries = self._data["entries"]
            targets = set()
            for k in keys:
                if k in entries:
                    targets.add(k)
                else:
                    prefix = k.rstrip("/") + "/"
                    targets.update(x for x in entries if x.startswith(prefix))
            root = self.root.resolve()
            for k in sorted(targets):
                for rel in entries[k].get("files", []):
                    p = (self.root / rel).resolve()
                    # never delete outside the cache folder
                    if root not in p.parents:
                        continue
                    try:
                        p.unlink()
                    except FileNotFoundError:
                        pass
                    # remove now-empty folders up to the dataset folder
                    parent = p.parent
                    while parent != root and root in parent.parents:
                        try:
                            parent.rmdir()
                        except OSError:
                            break
                        parent = parent.parent
                del entries[k]
                removed.append(k)
            self._save()
        return removed


class FolderWatcher:
    """Reports bytes written under a folder while a download runs."""

    def __init__(self, root: Path, on_bytes, interval: float = 0.5):
        self.root = root
        self.on_bytes = on_bytes
        self.interval = interval
        self._stop = threading.Event()
        self._start_size = folder_size(root)
        self._thread = threading.Thread(target=self._run, daemon=True)

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._thread.join(timeout=2)

    def _run(self):
        while not self._stop.wait(self.interval):
            self.on_bytes(max(0, folder_size(self.root) - self._start_size))
