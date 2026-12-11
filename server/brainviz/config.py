"""Runtime configuration (cache folder, web folder)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


def default_cache_dir() -> Path:
    env = os.environ.get("BRAINVIZ_CACHE")
    if env:
        return Path(env).expanduser()
    return Path.home() / ".brainviz"


def web_dir() -> Path:
    """Folder with the web page.

    Installed wheel: brainviz/web inside the package.
    Editable install / source checkout: <repo>/web.
    """
    here = Path(__file__).resolve().parent
    packaged = here / "web"
    if packaged.is_dir():
        return packaged
    return here.parents[1] / "web"


@dataclass
class Config:
    cache_dir: Path

    @classmethod
    def from_env(cls, cache_dir: str | os.PathLike | None = None) -> "Config":
        path = Path(cache_dir).expanduser() if cache_dir else default_cache_dir()
        path.mkdir(parents=True, exist_ok=True)
        return cls(cache_dir=path)
