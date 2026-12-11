"""Compact JSON encoding for numeric arrays (base64 little-endian)."""

from __future__ import annotations

import base64

import numpy as np

_DTYPES = {
    "f32": np.float32,
    "f64": np.float64,
    "u32": np.uint32,
    "i32": np.int32,
    "u8": np.uint8,
}


def enc(arr, dtype: str = "f32") -> dict:
    """Encode an array as {"dtype", "shape", "b64"}; NaN is preserved for floats."""
    a = np.ascontiguousarray(np.asarray(arr), dtype=_DTYPES[dtype]).astype(
        np.dtype(_DTYPES[dtype]).newbyteorder("<"), copy=False
    )
    return {
        "dtype": dtype,
        "shape": list(a.shape),
        "b64": base64.b64encode(a.tobytes()).decode("ascii"),
    }


def dec(obj: dict) -> np.ndarray:
    a = np.frombuffer(base64.b64decode(obj["b64"]), dtype=np.dtype(_DTYPES[obj["dtype"]]).newbyteorder("<"))
    return a.reshape(obj["shape"])


def clean(value):
    """Make numpy scalars / NaN JSON-friendly."""
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating, float)):
        v = float(value)
        return None if not np.isfinite(v) else v
    if isinstance(value, (np.bool_,)):
        return bool(value)
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean(v) for v in value]
    return value
