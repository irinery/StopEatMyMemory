#!/bin/sh
set -eu

project_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
build_output=$(SAFARI_PUBLIC_BUILD=1 sh "$project_dir/build.sh")
app=$(printf '%s\n' "$build_output" | sed -n 's/^App gerado em //p')
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")
extension="$app/Contents/PlugIns/StopEatMyMemory Extension.appex"
extension_version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$extension/Contents/Info.plist")
manifest_version=$(/usr/bin/plutil -extract version raw "$extension/Contents/Resources/manifest.json")
if [ "$version" != "$extension_version" ] || [ "$version" != "$manifest_version" ]; then
    printf '%s\n' 'As versões do app e da extensão precisam coincidir.' >&2
    exit 1
fi

/usr/bin/codesign --verify --deep --strict "$app"
for binary in "$app/Contents/MacOS/StopEatMyMemory" "$extension/Contents/MacOS/StopEatMyMemory Extension"; do
    case "$(lipo -archs "$binary")" in
        'arm64 x86_64'|'x86_64 arm64') ;;
        *) printf 'Binário sem as arquiteturas arm64 e x86_64: %s\n' "$binary" >&2; exit 1 ;;
    esac
    if ! /usr/bin/codesign -dv "$binary" 2>&1 | grep -qx 'Signature=adhoc'; then
        printf 'Binário sem assinatura ad hoc: %s\n' "$binary" >&2
        exit 1
    fi
done
for bundle in "$app" "$extension"; do
    key="$bundle/Contents/Resources/BridgeKey.txt"
    if [ ! -f "$key" ] || [ -s "$key" ]; then
        printf '%s\n' 'O pacote público precisa deixar a geração da chave para o instalador.' >&2
        exit 1
    fi
done

name="StopEatMyMemory-v$version-macOS-universal-ad-hoc"
output=$(mktemp -d "$project_dir/.build/release.XXXXXXXX")
stage="$output/$name"
mkdir "$stage"
/usr/bin/ditto "$app" "$stage/StopEatMyMemory.app"
cp "$project_dir/release/install.sh" "$stage/Instalar.sh"
cp "$project_dir/README.md" "$project_dir/LICENSE" "$stage/"
/usr/bin/ditto -c -k --sequesterRsrc --keepParent "$stage" "$output/$name.zip"
(cd "$output" && /usr/bin/shasum -a 256 "$name.zip" > "$name.zip.sha256")
printf 'ZIP: %s\nSHA-256: %s\n' "$output/$name.zip" "$output/$name.zip.sha256"
