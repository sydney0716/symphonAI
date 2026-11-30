#!/bin/sh
set -eu
source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
out=${1:-"$source_dir/lib"}
mkdir -p "$out"
stage=$(mktemp -d "$out/.notch.XXXXXX")
trap 'rm -rf "$stage"' EXIT
bundle="$stage/SymphonAI Notch.app"
mkdir -p "$bundle/Contents/MacOS"
cp "$source_dir/Info.plist" "$bundle/Contents/Info.plist"
node "$source_dir/generate-colors.mjs" "$stage/NotchColors.generated.swift"
xcrun swiftc -module-cache-path "$out/.module-cache" -O -target "${2:-$(uname -m)}-apple-macos13.0" "$source_dir"/*.swift "$stage/NotchColors.generated.swift" -o "$bundle/Contents/MacOS/SymphonAI Notch"
/usr/bin/codesign --force --sign - "$bundle"
rm -rf "$out/SymphonAI Notch.app"
mv "$bundle" "$out/"
