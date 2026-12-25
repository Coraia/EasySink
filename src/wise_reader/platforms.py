"""Runtime platform detection shared by desktop and embedded backends."""

import os
import sys


def embedded_runtime() -> bool:
    """True for the embedded Android (Chaquopy) backend, which cannot spawn
    child Python interpreters. Detection prefers the CPython Android marker,
    then the APK launcher contract (WR_APP_ROOT is only set by
    android_backend); WR_EMBEDDED_PDF enables desktop smoke tests."""
    return (sys.platform == "android"
            or hasattr(sys, "getandroidapilevel")
            or "WR_APP_ROOT" in os.environ
            or os.environ.get("WR_EMBEDDED_PDF") == "1")
