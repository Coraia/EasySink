#!/bin/sh
set -euo pipefail

REPO_ROOT="$(cd "$PROJECT_DIR/.." && pwd)"
APP_DEST="$CODESIGNING_FOLDER_PATH/app"

echo "[EasySink-iOS] Syncing web/, src/wise_reader/, ios_backend.py, and dictionary..."
mkdir -p "$APP_DEST/src" "$APP_DEST/python" "$APP_DEST/web" "$APP_DEST/data"

rsync -a --delete --exclude '.DS_Store' --exclude '__pycache__' \
    "$REPO_ROOT/web/" "$APP_DEST/web/"
rsync -a --delete --exclude '.DS_Store' --exclude '__pycache__' --exclude '*.pyc' \
    "$REPO_ROOT/src/wise_reader/" "$APP_DEST/src/wise_reader/"
cp "$PROJECT_DIR/EasySink/Python/ios_backend.py" "$APP_DEST/python/ios_backend.py"

if [ -f "$PROJECT_DIR/Vendor/stardict.db" ]; then
    rsync -a "$PROJECT_DIR/Vendor/stardict.db" "$APP_DEST/data/stardict.db"
elif [ -f "$REPO_ROOT/data/stardict.db" ]; then
    rsync -a "$REPO_ROOT/data/stardict.db" "$APP_DEST/data/stardict.db"
else
    echo "[EasySink-iOS] Warning: compact stardict.db not found; run python3 scripts/ios/bootstrap.py"
fi

if [ "$EFFECTIVE_PLATFORM_NAME" = "-iphonesimulator" ]; then
    SITE_SRC="$PROJECT_DIR/Vendor/site-packages-iphonesimulator"
elif [ "$EFFECTIVE_PLATFORM_NAME" = "-iphoneos" ]; then
    SITE_SRC="$PROJECT_DIR/Vendor/site-packages-iphoneos"
else
    echo "[EasySink-iOS] Unsupported EFFECTIVE_PLATFORM_NAME=$EFFECTIVE_PLATFORM_NAME"
    exit 1
fi

if [ ! -d "$SITE_SRC" ]; then
    echo "[EasySink-iOS] Missing $SITE_SRC — run: python3 scripts/ios/bootstrap.py"
    exit 1
fi

rm -rf "$CODESIGNING_FOLDER_PATH/app_packages"
rsync -a --exclude '__pycache__' --exclude '*.pyc' "$SITE_SRC/" "$CODESIGNING_FOLDER_PATH/app_packages/"

# Ensure codesign identity is valid even for unsigned simulator builds.
export EXPANDED_CODE_SIGN_IDENTITY="${EXPANDED_CODE_SIGN_IDENTITY:--}"
export EXPANDED_CODE_SIGN_IDENTITY_NAME="${EXPANDED_CODE_SIGN_IDENTITY_NAME:-ad-hoc}"

source "$PROJECT_DIR/Vendor/Python.xcframework/build/utils.sh"
install_python Vendor/Python.xcframework
install_site_packages Vendor/Python.xcframework app_packages

# Touch a declared output inside the .app bundle so Xcode always re-runs CodeSign
# after incremental web/ or src/wise_reader/ updates.
date -u +"%Y-%m-%dT%H:%M:%SZ" > "$APP_DEST/.bundle-stamp"
