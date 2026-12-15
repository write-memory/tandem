#!/usr/bin/env bash
# Cross-compile the three Windows programs on Linux.
#
# Needs:
#   * the mingw-w64 linker:      apt install gcc-mingw-w64-x86-64-posix
#   * the Rust standard library for x86_64-pc-windows-gnu, matching the
#     installed compiler:        rustup target add x86_64-pc-windows-gnu
#     (the first build got the same official files from conda-forge's
#     rust-std-x86_64-pc-windows-gnu package, because the build machine could
#     not reach static.rust-lang.org)
#
# The result is target/x86_64-pc-windows-gnu/release/{tandem.exe, tandem-listener.exe,
# tandem-console.exe, WebView2Loader.dll}. GNU-toolchain builds of the console
# load WebView2Loader.dll at run time, so it must stay next to the exe.
#
# On Windows itself none of this is needed: `cargo build --release` with the
# MSVC toolchain gives a console exe that needs no DLL beside it.
set -euo pipefail
cd "$(dirname "$0")/.."

export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER="${CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER:-x86_64-w64-mingw32-gcc}"
cargo build --release --target x86_64-pc-windows-gnu -p tandem -p tandem-console -p tandem-listener

# Fail here, not on the PC it is unzipped on, if an exe lacks the manifest it needs to start.
scripts/check-windows-exes.sh target/x86_64-pc-windows-gnu/release
