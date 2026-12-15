#!/usr/bin/env bash
# Collect the Windows programs into dist/Tandem and zip them.
#
#   scripts/package.sh [folder with the built exes]
#
# The default is the cross-compiled output. For a build made on Windows, pass
# target/release.
set -euo pipefail
cd "$(dirname "$0")/.."

FROM="${1:-target/x86_64-pc-windows-gnu/release}"
OUT=dist/Tandem
rm -rf dist
mkdir -p "$OUT"

cp "$FROM/tandem-console.exe" "$OUT/Tandem Console.exe"
cp "$FROM/tandem-listener.exe" "$OUT/Tandem Listener.exe"
cp "$FROM/tandem.exe" "$OUT/tandem.exe"
# Only GNU-toolchain builds have (and need) the loader DLL.
if [ -f "$FROM/WebView2Loader.dll" ]; then cp "$FROM/WebView2Loader.dll" "$OUT/"; fi

cp "scripts/READ ME FIRST.txt" "$OUT/"

# No zip with an exe that Windows would refuse to start.
scripts/check-windows-exes.sh "$OUT"

# No folder inside the zip: unpacked into C:\Tandem, the files land right there.
(cd "$OUT" && rm -f ../Tandem-windows-x64.zip && zip -q -r ../Tandem-windows-x64.zip .)
ls -la "$OUT" dist/Tandem-windows-x64.zip
(cd "$OUT" && sha256sum *.exe *.dll 2>/dev/null)
