"""Background download jobs, run one at a time."""

from __future__ import annotations

import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor


class Jobs:
    def __init__(self):
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="download")
        self._jobs: dict[str, dict] = {}
        self._lock = threading.Lock()

    def submit(self, label: str, fn, **meta) -> str:
        job_id = uuid.uuid4().hex[:12]
        job = {
            "id": job_id,
            "label": label,
            "status": "queued",
            "bytes": 0,
            "total_bytes": None,
            "step": "",
            "error": None,
            "created": time.time(),
            **meta,
        }
        with self._lock:
            self._jobs[job_id] = job

        def progress(**kw):
            with self._lock:
                job.update(kw)

        def run():
            progress(status="running")
            try:
                fn(progress)
                progress(status="done", step="")
            except Exception as e:  # noqa: BLE001 - report any failure to the page
                progress(status="error", error=f"{type(e).__name__}: {e}", trace=traceback.format_exc())

        self._pool.submit(run)
        return job_id

    def find_active(self, dataset: str, session_id: str, piece: str) -> str | None:
        """Id of a queued or running job that already covers this piece."""
        with self._lock:
            for j in self._jobs.values():
                if (j["status"] in ("queued", "running") and j.get("dataset") == dataset
                        and j.get("session_id") == str(session_id) and piece in j.get("pieces", [])):
                    return j["id"]
        return None

    def get(self, job_id: str) -> dict | None:
        with self._lock:
            j = self._jobs.get(job_id)
            return dict(j) if j else None

    def list(self) -> list[dict]:
        with self._lock:
            jobs = sorted(self._jobs.values(), key=lambda j: j["created"], reverse=True)
            return [dict(j) for j in jobs[:50]]
