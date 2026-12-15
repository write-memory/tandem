#!/usr/bin/env bash
# Fail when a Windows exe would not start because it lacks its manifest.
#
#   scripts/check-windows-exes.sh [folder with the built exes]
#
# The tray menu code (muda) imports TaskDialogIndirect from comctl32.dll, which
# only Common Controls 6 has. An exe that imports it must carry a manifest that
# asks for Common Controls 6, or Windows refuses to start it with "The
# procedure entry point TaskDialogIndirect could not be located". That is how
# Tandem Listener.exe shipped in 1.6.0. Both window programs must carry the
# manifest whatever they import.
set -euo pipefail
cd "$(dirname "$0")/.."

FROM="${1:-target/x86_64-pc-windows-gnu/release}"
MANIFEST="Microsoft.Windows.Common-Controls"
bad=0
seen=0

has() { LC_ALL=C grep -a -q -F "$1" "$2"; }

for exe in "$FROM"/*.exe; do
	[ -f "$exe" ] || continue
	seen=$((seen + 1))
	name=$(basename "$exe")
	case "$name" in
		"Tandem Console.exe" | "Tandem Listener.exe" | tandem-console.exe | tandem-listener.exe) needs=yes ;;
		*) needs=no ;;
	esac
	if has TaskDialogIndirect "$exe"; then needs=yes; fi
	if [ "$needs" = yes ] && ! has "$MANIFEST" "$exe"; then
		echo "check-windows-exes: $name has no Common Controls 6 manifest, so Windows would refuse to start it." >&2
		bad=1
	fi
done

if [ "$seen" -eq 0 ]; then
	echo "check-windows-exes: no .exe files in $FROM" >&2
	exit 1
fi
if [ "$bad" -ne 0 ]; then exit 1; fi
echo "check-windows-exes: $seen exes in $FROM carry the manifests they need."
