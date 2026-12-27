#!/usr/bin/env bash
# The dev container's tools, in the versions CI uses (.github/workflows/ci.yml): nasm 2.16.03, fasm 1.73.32 and
# Unicorn 2.1.4 for the differential tests, Chromium for the browser tests, emsdk for the core. Into /opt/pocketasm
# (CMake, for the core's build: the distribution's package).
set -euo pipefail
T=/opt/pocketasm
sudo mkdir -p "$T" && sudo chown "$(id -u):$(id -g)" "$T"
cd "$T"

# nasm, fasm: the Debian packages CI pins, unpacked (no install)
curl -fsSLO http://deb.debian.org/debian/pool/main/n/nasm/nasm_2.16.03-1_amd64.deb
curl -fsSLO http://deb.debian.org/debian/pool/main/f/fasm/fasm_1.73.32-1+b1_amd64.deb
sha256sum -c - <<'SUMS'
e5096e91356d643f54d46f3ede1d8d44e45c81a3995fb057c28ec51e3791818f  nasm_2.16.03-1_amd64.deb
cb59a3ec163cb67392cc8c63578a0422392b610e1f769181d7787f8b7838026b  fasm_1.73.32-1+b1_amd64.deb
SUMS
for d in nasm_*.deb fasm_*.deb; do dpkg -x "$d" tools; done
rm -f ./*.deb

# Unicorn (the CPU reference)
python3 -m venv uc
uc/bin/pip install -q unicorn==2.1.4

# CMake (the base image has none; npm run build:core needs it) and the 32-bit C library (fasm is a 32-bit program:
# without it, it doesn't start and its tests are skipped)
sudo apt-get update -qq
sudo apt-get install -y -qq cmake libc6-i386

# emsdk, the version in core/EMSDK_VERSION
cd - >/dev/null
V=$(cat core/EMSDK_VERSION)
[ -d "$T/emsdk" ] || git clone -q --depth 1 https://github.com/emscripten-core/emsdk.git "$T/emsdk"
"$T/emsdk/emsdk" install "$V" >/dev/null
"$T/emsdk/emsdk" activate "$V" >/dev/null

# the app's dev dependencies and Chromium (with its system libraries) for the browser tests
npm ci
npx --yes playwright-core install --with-deps chromium

# do both assemblers start? (tests for a missing one are skipped, not failed)
C=$(mktemp -d)
echo nop > "$C/a.asm"
"$T/tools/usr/bin/nasm" -f bin -o "$C/nasm.bin" "$C/a.asm"
"$T/tools/usr/bin/fasm" "$C/a.asm" "$C/fasm.bin" >/dev/null
rm -r "$C"

echo "PocketASM dev container ready: npm test, npm run test:e2e, npm run build:core"
