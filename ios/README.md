# EasySink iOS Client

Native UIKit + `WKWebView` iOS shell embedding CPython 3.13 (`Python.xcframework`) and running the shared local `wise_reader` FastAPI backend + `web/` reading UI on loopback `127.0.0.1`.

## Quick Start (Xcode)

1. Bootstrap the embedded Python 3.13 XCFramework, prebuilt iOS `arm64` wheels (`pydantic-core`, `pillow`, `fastapi`, `uvicorn`, `httpx`), compact mobile lexicon, and Xcode project:
   ```sh
   python3 scripts/ios/bootstrap.py
   ```
2. Open the project in Xcode:
   ```sh
   open ios/EasySink.xcodeproj
   ```
3. To run on a physical iPhone over USB:
   - Select the `EasySink` target → **Signing & Capabilities** → pick your **Team** (personal Apple ID works for local dev).
   - Connect your iPhone, select it as the run destination, and press **Cmd+R**.
4. To verify CLI builds without signing:
   ```sh
   xcodebuild -project ios/EasySink.xcodeproj -scheme EasySink -configuration Debug -sdk iphoneos -arch arm64 -derivedDataPath ios/DerivedData CODE_SIGNING_ALLOWED=NO build
   ```

## Architecture Notes

- **Embedded runtime**: Uses BeeWare `Python-3.13-iOS-support` (`Python.xcframework`) and PEP 730 `utils.sh` to convert `.so` extensions (`lib-dynload`, `pydantic_core`, `PIL`) into signed `Frameworks/*.framework` bundles automatically during Xcode builds.
- **Shared mobile UI**: `EasySinkViewController.swift` injects `window.easySinkHost` (`platform: "ios"`) at document start so `web/host-bridge.js` enables `data-mobile-host="true"`, safe-area insets, theme status bar sync, native `AVSpeechSynthesizer` TTS, and haptics automatically.
- **Data isolation**: User SQLite database (`user.db`), caches, and notes live inside iOS `Application Support/EasySink/` inside the app sandbox.
