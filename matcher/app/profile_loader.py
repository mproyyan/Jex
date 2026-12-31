"""Optional server-side default profile loader for VPS-mounted profile.json."""

from __future__ import annotations

import json
from pathlib import Path


def _clean_list(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    result: list[str] = []
    for item in value:
        text = str(item or "").strip()
        if text:
            result.append(text)
    return result


def load_default_profile(path: str | None) -> tuple[list[str], list[str]]:
    """Load default (experiences, negatives) from a JSON file if configured and present.

    Returns ([], []) when path is unset or does not exist.
    Raises ValueError if the file exists but contains invalid JSON or a non-object root.
    """
    if not path or not str(path).strip():
        return [], []

    file_path = Path(str(path).strip())
    if not file_path.exists():
        return [], []

    try:
        raw = json.loads(file_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON in default profile file {file_path}: {exc}") from exc

    if not isinstance(raw, dict):
        raise ValueError(f"Default profile file {file_path} must contain a JSON object")

    return _clean_list(raw.get("experiences")), _clean_list(raw.get("negatives"))
