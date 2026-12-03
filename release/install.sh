#!/bin/sh
set -eu

archive_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
app_name=StopEatMyMemory.app
source_app="$archive_dir/$app_name"
destination=${1:-"$HOME/Applications"}
extension_path='Contents/PlugIns/StopEatMyMemory Extension.appex'
key_path=Contents/Resources/BridgeKey.txt

if [ "$(uname -s)" != Darwin ]; then
    printf '%s\n' 'Este instalador funciona no macOS.' >&2
    exit 1
fi
if [ -e "$destination/$app_name" ] || [ -L "$destination/$app_name" ]; then
    printf 'Já existe um app em %s. Encerre e mova a cópia anterior antes de atualizar.\n' "$destination/$app_name" >&2
    exit 1
fi

/usr/bin/codesign --verify --deep --strict "$source_app"
mkdir -p "$destination"
stage=$(mktemp -d "$destination/.StopEatMyMemory.XXXXXXXX")
app="$stage/$app_name"
extension="$app/$extension_path"
/usr/bin/ditto "$source_app" "$app"

(umask 077; /usr/bin/openssl rand -hex 32 > "$stage/BridgeKey.txt")
install -m 600 "$stage/BridgeKey.txt" "$extension/$key_path"
mv -f "$stage/BridgeKey.txt" "$app/$key_path"
chmod 600 "$app/$key_path"

for bundle in "$extension" "$app"; do
    /usr/bin/codesign --force --sign - --preserve-metadata=identifier,entitlements,flags "$bundle"
done
/usr/bin/codesign --verify --deep --strict "$app"

mv -n "$app" "$destination/"
if [ -e "$app" ]; then
    printf 'A instalação já existe em %s. A cópia preparada está em %s.\n' "$destination/$app_name" "$app" >&2
    exit 1
fi
rmdir "$stage"
printf 'Instalado em %s\n' "$destination/$app_name"
