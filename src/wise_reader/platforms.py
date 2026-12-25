"""Runtime platform detection shared by desktop and embedded backends."""

import os
import sys


def embedded_runtime() -> bool:
    """True for embedded mobile (Android Chaquopy / iOS Python.xcframework)
    backends, which cannot spawn child Python interpreters. Detection prefers
    CPython platform markers (PEP 730/738), then the app launcher contract
    (WR_APP_ROOT); WR_EMBEDDED_PDF enables desktop smoke tests."""
    return (sys.platform in ("android", "ios")
            or hasattr(sys, "getandroidapilevel")
            or "WR_APP_ROOT" in os.environ
            or os.environ.get("WR_EMBEDDED_PDF") == "1")
