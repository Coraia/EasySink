#!/usr/bin/env python3
"""Run the fast core regression safety net across backend, JS units, and core E2E."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

CORE_E2E_SPECS = [
    "tests/browser/word-popover.spec.js",
    "tests/browser/card-switching.spec.js",
    "tests/browser/collections-word.spec.js",
    "tests/browser/importer.spec.js",
    "tests/browser/reader.spec.js",
    "tests/browser/page-translation.spec.js",
    "tests/browser/immersive-v3.spec.js",
    "tests/browser/feedback.spec.js",
    "tests/browser/reader-trackpad.spec.js",
    "tests/browser/phone-product-audit.spec.js",
]


def _run_stage(name: str, command: list[str], report: Path | None) -> tuple[float, int, int | None]:
    print(f"\n=== [{name}] {' '.join(command)} ===", flush=True)
    started = time.monotonic()
    env = {**os.environ, "WR_E2E_REGRESSION_REPORT": str(report)} if report else None
    result = subprocess.run(command, cwd=ROOT, env=env)
    elapsed = time.monotonic() - started
    skipped = None
    if report is not None and (result.returncode == 0 or report.is_file()):
        skipped = json.loads(report.read_text(encoding="utf-8"))["stats"]["skipped"]
    return elapsed, result.returncode, skipped


def main() -> int:
    """Parse mode flags, run selected regression stages, and print timing summary."""
    parser = argparse.ArgumentParser(description="Run EasySink core regression checks.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--backend-only", action="store_true", help="Run pytest and Node unit checks only.")
    mode.add_argument("--e2e-only", action="store_true", help="Run curated core Playwright specs only.")
    args = parser.parse_args()

    stages: list[tuple[str, list[str]]] = []
    if not args.e2e_only:
        stages.append(
            ("pytest", [str(ROOT / ".venv/bin/pytest"), "--ignore=tests/browser", "--ignore=tests/measurement", "-q"])
        )
        stages.append(("node-unit", ["node", "--test", "tests/page-curl-cache.test.js"]))
    if not args.backend_only:
        stages.append(("e2e-core", ["npx", "--no-install", "playwright", "test", *CORE_E2E_SPECS]))

    results: list[tuple[str, float, int, int | None]] = []
    exit_code = 0
    total_start = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="wise-reader-regression-") as directory:
        for name, command in stages:
            report = Path(directory) / "playwright.json" if name == "e2e-core" else None
            elapsed, exit_code, skipped = _run_stage(name, command, report)
            results.append((name, elapsed, exit_code, skipped))
            if exit_code:
                break

    print("\n=== Regression Summary ===")
    for name, elapsed, code, skipped in results:
        status = f"FAILED (exit {code})" if code else "PASS"
        if skipped is not None:
            status += f", skipped {skipped}"
        print(f"  {name:<10s} {elapsed:6.1f}s  {status}")
    print(f"Total: {time.monotonic() - total_start:.1f}s")
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
