#!/bin/sh
set -eu

project_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
mkdir -p "$project_dir/.build"
build_dir=$(mktemp -d "$project_dir/.build/safari.XXXXXXXX")
cp -R "$project_dir/macos/." "$build_dir/"

app="$build_dir/Generated/App"
extension="$build_dir/Generated/Extension"
iconset="$app/Icons.xcassets/AppIcon.appiconset"
mkdir -p "$iconset" "$extension"
cp "$project_dir/native/safari-tabs.js" "$app/"
cp -R "$project_dir/extension/." "$extension/"

if [ "${SAFARI_PUBLIC_BUILD:-0}" = 1 ]; then
    if [ -n "${SAFARI_SIGN_IDENTITY:-}" ]; then
        printf '%s\n' 'O pacote público exige assinatura ad hoc.' >&2
        exit 1
    fi
    configuration=Release
    : > "$app/BridgeKey.txt"
    set -- 'ARCHS=arm64 x86_64' ONLY_ACTIVE_ARCH=NO
else
    configuration=Debug
    (umask 077; openssl rand -hex 32 > "$app/BridgeKey.txt")
    set --
fi
cp "$app/BridgeKey.txt" "$extension/BridgeKey.txt"
for size in 16 32 48 128; do
    sips -z "$size" "$size" "$project_dir/assets/logo.png" --out "$extension/icon-$size.png" >/dev/null
done
swift "$project_dir/macos/ExtensionManifest.swift" "$extension/manifest.json"

printf '%s\n' '{"info":{"author":"xcode","version":1}}' > "$app/Icons.xcassets/Contents.json"
{
    printf '%s\n' '{"images":['
    separator=''
    for size in 16 32 128 256 512; do
        for scale in 1 2; do
            pixels=$((size * scale))
            filename="icon-$size-$scale.png"
            sips -z "$pixels" "$pixels" "$project_dir/assets/logo.png" --out "$iconset/$filename" >/dev/null
            printf '%s{"filename":"%s","idiom":"mac","scale":"%sx","size":"%sx%s"}\n' \
                "$separator" "$filename" "$scale" "$size" "$size"
            separator=','
        done
    done
    printf '%s\n' '],"info":{"author":"xcode","version":1}}'
} > "$iconset/Contents.json"

(cd "$build_dir" && xcodegen generate)

if [ -n "${SAFARI_SIGN_IDENTITY:-}" ]; then
    set -- "CODE_SIGN_IDENTITY=$SAFARI_SIGN_IDENTITY"
    if [ -n "${SAFARI_DEVELOPMENT_TEAM:-}" ]; then
        set -- "$@" "DEVELOPMENT_TEAM=$SAFARI_DEVELOPMENT_TEAM"
    fi
fi

xcodebuild -quiet \
    -project "$build_dir/StopEatMyMemory.xcodeproj" \
    -scheme StopEatMyMemory \
    -configuration "$configuration" \
    -destination 'platform=macOS' \
    -derivedDataPath "$build_dir/build" "$@" build

printf '\nApp gerado em %s\n' "$build_dir/build/Build/Products/$configuration/StopEatMyMemory.app"
