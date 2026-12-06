#!/usr/bin/env bash
# Generate the release signing keystore for Vibe Mobile.
#
# The password is taken from the environment (never hardcoded). Mirrors the Grimoire
# convention: signing material lives outside git, and the same keystore must sign every
# future update — back it up.
#
#   VIBE_KEYSTORE_PASSWORD=...  (required)   store password
#   VIBE_KEY_PASSWORD=...       (optional)   key password — defaults to the store password
#   VIBE_KEY_ALIAS=...          (optional)   key alias — defaults to "vibe"
#
# Usage: VIBE_KEYSTORE_PASSWORD=secret bash scripts/android-keystore.sh [keystore-path]
set -euo pipefail

KEYSTORE="${1:-release.keystore}"
ALIAS="${VIBE_KEY_ALIAS:-vibe}"

if ! command -v keytool >/dev/null 2>&1; then
  echo "error: keytool not found — install a JDK (17 or 21; Gradle 8.x does not support JDK 22+)." >&2
  exit 1
fi

: "${VIBE_KEYSTORE_PASSWORD:?set VIBE_KEYSTORE_PASSWORD to the keystore password}"

if [ -f "$KEYSTORE" ]; then
  echo "keystore already exists at '$KEYSTORE' — refusing to overwrite (this would invalidate future updates)."
  exit 0
fi

keytool -genkeypair -v \
  -keystore "$KEYSTORE" \
  -alias "$ALIAS" \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -storepass "$VIBE_KEYSTORE_PASSWORD" \
  -keypass "${VIBE_KEY_PASSWORD:-$VIBE_KEYSTORE_PASSWORD}" \
  -dname "CN=Vibe Mobile, OU=loudmumble, O=loudmumble, C=US"

echo
echo "Created '$KEYSTORE' (alias='$ALIAS')."
echo "BACK THIS FILE UP. The same keystore must sign every future update — if it is lost you"
echo "cannot update the app and must republish under a new package name."
