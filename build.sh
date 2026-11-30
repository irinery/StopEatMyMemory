#!/bin/sh
set -eu

project_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
mkdir -p "$project_dir/.build"
build_dir=$(mktemp -d "$project_dir/.build/safari.XXXXXXXX")

xcrun safari-web-extension-packager "$project_dir/extension" \
    --project-location "$build_dir" \
    --app-name StopEatMyMemory \
    --bundle-identifier com.irinery.StopEatMyMemory \
    --macos-only --swift --no-open --no-prompt

xcodebuild \
    -quiet \
    -project "$build_dir/StopEatMyMemory/StopEatMyMemory.xcodeproj" \
    -scheme StopEatMyMemory \
    -destination 'platform=macOS' \
    -derivedDataPath "$build_dir/build" \
    CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= build

printf '\nApp gerado em %s\n' "$build_dir/build/Build/Products/Debug/StopEatMyMemory.app"
