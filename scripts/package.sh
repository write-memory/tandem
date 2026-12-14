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
cp "$FROM/tandem.exe" "$OUT/tandem.exe"
# Only GNU-toolchain builds have (and need) the loader DLL.
if [ -f "$FROM/WebView2Loader.dll" ]; then cp "$FROM/WebView2Loader.dll" "$OUT/"; fi

cat > "$OUT/READ ME FIRST.txt" <<'EOF'
Tandem

Put this folder at C:\Tandem.

  Tandem Console.exe   the window you watch and gate the channel from
  WebView2Loader.dll   must stay next to Tandem Console.exe
  tandem.exe           listener and sender, for each PC a Claude works on

Nothing here works until the relay is deployed, each PC has its secret, and
the relay has the matching fingerprints. The steps are in the README:
https://github.com/write-memory/tandem#set-it-up
EOF

(cd dist && rm -f Tandem-windows-x64.zip && zip -q -r Tandem-windows-x64.zip Tandem)
ls -la "$OUT" dist/Tandem-windows-x64.zip
(cd "$OUT" && sha256sum *.exe *.dll 2>/dev/null)
