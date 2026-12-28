"""Sandbox entrypoint for predicted-options-all-week-01 (program/v1, Python 3.13, stdlib only).

Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
Live trading runs on your own infrastructure using starter/python/main.py or starter/node/bot.mjs;
this sandbox runs with no network and env_secrets: false.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sys

NAME = "ZXW Options Racer"


def reject_constant(value: str) -> None:
    raise ValueError(f"Invalid JSON constant: {value}")


def main() -> int:
    bot_dir = Path(os.environ.get("MAKEFUN_BOT_DIR", "/bot"))
    output_dir = Path(os.environ.get("MAKEFUN_OUTPUT_DIR", "/output"))
    src = bot_dir / "PREDICTED.json"
    dst = output_dir / "PREDICTED.json"
    print(f"{NAME}: Validating {src}", flush=True)
    try:
        data = json.loads(src.read_text(encoding="utf-8"), parse_constant=reject_constant)
        if not isinstance(data, dict):
            raise ValueError("Expected a JSON object")
        missing = [key for key in ("handle", "order", "receipt") if key not in data]
        if missing:
            raise ValueError(f"Missing fields: {', '.join(missing)}")
        output_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
    except (OSError, ValueError, RecursionError) as exc:
        print(f"{NAME}: PREDICTED.json failed: {exc}", file=sys.stderr)
        return 1
    print(f"{NAME}: Copied validated PREDICTED.json to {dst}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
