#!/usr/bin/env python3
"""Run the skill spec check.

The parser lives in tests/validate_skills.py because it is a CI/linter helper,
not a production reader. This wrapper keeps the documented command working.
"""
from __future__ import annotations

import runpy
from pathlib import Path

if __name__ == "__main__":
    runpy.run_path(
        str(Path(__file__).resolve().parents[1] / "tests" / "validate_skills.py"),
        run_name="__main__",
    )
