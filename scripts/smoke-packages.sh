#!/usr/bin/env bash
# Install-package smoke checks (atom 6.4.02).
#
# Usage: scripts/smoke-packages.sh [artifacts-dir]   (default: dist-packages)
#
# Verifies the five release artifacts produced by .github/workflows/release.yml:
#   .deb      - ar archive containing debian-binary; dpkg-deb --info when available
#   .rpm      - RPM lead magic (ED AB EE DB); rpm -qip when available
#   .AppImage - ELF magic at offset 0
#   .exe      - PE "MZ" header
#   .apk      - valid zip (arm64 APK additionally must be <= 20 MiB)
# Exits non-zero if any expected artifact is missing or malformed.

set -uo pipefail

DIR="${1:-dist-packages}"
failures=0

pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }

find_first() {
  # $1 = glob fragment
  find "$DIR" -maxdepth 2 -type f -name "$1" 2>/dev/null | head -1
}

magic4() {
  # prints first 4 bytes as hex pairs
  od -An -tx1 -N4 "$1" 2>/dev/null | tr -d ' \n'
}

deb=$(find_first '*.deb')
if [ -z "$deb" ]; then
  fail "deb: no .deb artifact in $DIR"
else
  head_magic=$(head -c 8 "$deb")
  if [ "$head_magic" != '!<arch>' ]; then
    fail "deb: $deb is not an ar archive"
  elif command -v dpkg-deb >/dev/null 2>&1; then
    if dpkg-deb --info "$deb" >/dev/null 2>&1; then pass "deb: $deb"; else fail "deb: dpkg-deb --info failed for $deb"; fi
  else
    pass "deb: $deb (ar magic; dpkg-deb unavailable)"
  fi
fi

rpm_file=$(find_first '*.rpm')
if [ -z "$rpm_file" ]; then
  fail "rpm: no .rpm artifact in $DIR"
elif [ "$(magic4 "$rpm_file")" = "edabeedb" ]; then
  if command -v rpm >/dev/null 2>&1 && ! rpm -qip "$rpm_file" >/dev/null 2>&1; then
    fail "rpm: rpm -qip failed for $rpm_file"
  else
    pass "rpm: $rpm_file"
  fi
else
  fail "rpm: $rpm_file has no RPM lead magic"
fi

appimage=$(find_first '*.AppImage')
if [ -z "$appimage" ]; then
  fail "appimage: no .AppImage artifact in $DIR"
elif [ "$(magic4 "$appimage")" = "7f454c46" ]; then
  pass "appimage: $appimage"
else
  fail "appimage: $appimage is not an ELF binary"
fi

exe=$(find_first '*.exe')
if [ -z "$exe" ]; then
  fail "exe: no .exe artifact in $DIR"
elif [ "$(head -c 2 "$exe")" = "MZ" ]; then
  pass "exe: $exe"
else
  fail "exe: $exe lacks MZ header"
fi

apk=$(find "$DIR" -maxdepth 2 -type f -name '*.apk' 2>/dev/null | grep -Ei 'arm64|aarch64' | head -1)
if [ -z "$apk" ]; then
  apk=$(find_first '*.apk')
fi
if [ -z "$apk" ]; then
  fail "apk: no .apk artifact in $DIR"
elif unzip -t "$apk" >/dev/null 2>&1; then
  case "$apk" in
    *arm64*|*aarch64*)
      size=$(stat -c%s "$apk")
      if [ "$size" -le 20971520 ]; then pass "apk: $apk (${size} bytes <= 20 MiB)"; else fail "apk: $apk exceeds 20 MiB (${size} bytes)"; fi
      ;;
    *)
      pass "apk: $apk"
      ;;
  esac
else
  fail "apk: $apk is not a valid zip/APK"
fi

if [ "$failures" -gt 0 ]; then
  echo "smoke-packages: $failures check(s) failed" >&2
  exit 1
fi
echo "smoke-packages: all artifacts OK"
