#!/usr/bin/env bash
#
# fleet-e2e.sh — local end-to-end proof of vibe's fleet identity chain.
#
# Stands up a THROWAWAY darkwarden authority (built from a temp copy of the dev
# source, never the dev repo itself), then drives it with vibe's TS client to
# prove, against the real authority:
#   - enroll a join token  → SVID + capability token
#   - mint an attenuated child (caps ⊆ parent), and a 403 when caps exceed parent
#   - read the denylist over mutual TLS
#   - operator revoke → identity appears on the denylist (the kill-switch signal)
#
# Touches nothing outside a mktemp dir; the RPi/production authority is untouched.
#
# Usage:  scripts/fleet-e2e.sh
# Env:    DARKWARDEN_SRC  (default ../../darkwarden)   PORT (default 18200)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VIBE_DIR="$(cd "$HERE/.." && pwd)"
DARKWARDEN_SRC="${DARKWARDEN_SRC:-$VIBE_DIR/../darkwarden}"
PORT="${PORT:-18200}"
URL="https://localhost:$PORT"

TMP="$(mktemp -d)"
DW_PID=""
cleanup() {
  [[ -n "$DW_PID" ]] && kill "$DW_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "▎ throwaway dir: $TMP"
echo "▎ darkwarden source: $DARKWARDEN_SRC"
[[ -d "$DARKWARDEN_SRC" ]] || { echo "darkwarden source not found"; exit 1; }

# 1. Throwaway copy + a CA/server-cert setup helper (built inside the copy).
cp -r "$DARKWARDEN_SRC" "$TMP/darkwarden"
rm -rf "$TMP/darkwarden/data" "$TMP/darkwarden/.git"
mkdir -p "$TMP/darkwarden/cmd/dw-setup"
cat > "$TMP/darkwarden/cmd/dw-setup/main.go" <<'GO'
package main

import (
	"net"
	"os"
	"path/filepath"
	"time"

	"github.com/loudmumble/mtls-core/certgen"
)

// dw-setup writes the issuing CA (ca.crt/ca.key, read by issuer.Load) and a
// server TLS cert signed by it into the dir given as arg1.
func main() {
	dir := os.Args[1]
	must(os.MkdirAll(dir, 0o700))
	ca, err := certgen.NewCA("fleet-e2e", 24*time.Hour)
	must(err)
	caCert, caKey, err := ca.PEM()
	must(err)
	write(filepath.Join(dir, "ca.crt"), caCert)
	write(filepath.Join(dir, "ca.key"), caKey)
	srvCert, srvKey, err := ca.Issue("darkwarden", []string{"localhost"}, []net.IP{net.IPv4(127, 0, 0, 1)}, 24*time.Hour)
	must(err)
	write(filepath.Join(dir, "srv.crt"), srvCert)
	write(filepath.Join(dir, "srv.key"), srvKey)
}

func write(p string, b []byte) { must(os.WriteFile(p, b, 0o600)) }
func must(err error) {
	if err != nil {
		panic(err)
	}
}
GO

CA_DIR="$TMP/ca"
echo "▎ building darkwarden + setup helper (throwaway)"
( cd "$TMP/darkwarden" && go build -o "$TMP/dw" ./cmd/darkwarden && go run ./cmd/dw-setup "$CA_DIR" )

# 2. Run the authority over TLS (verify-client-cert-if-given).
echo "▎ starting darkwarden on $URL"
DARKWARDEN_BIND=127.0.0.1 \
DARKWARDEN_PORT="$PORT" \
DARKWARDEN_CA_DIR="$CA_DIR" \
DARKWARDEN_TLS_CERT="$CA_DIR/srv.crt" \
DARKWARDEN_TLS_KEY="$CA_DIR/srv.key" \
DARKWARDEN_TLS_CA="$CA_DIR/ca.crt" \
DARKWARDEN_DB="$TMP/dw.db" \
DARKWARDEN_OPERATOR_TOKEN="op-e2e" \
DARKWARDEN_TRUST_DOMAIN="fleet.local" \
DARKWARDEN_SVID_TTL="1h" \
  "$TMP/dw" serve &
DW_PID=$!

# 3. Wait for health.
for i in $(seq 1 50); do
  if curl -sf --cacert "$CA_DIR/ca.crt" "$URL/health" >/dev/null 2>&1; then break; fi
  sleep 0.2
  [[ $i -eq 50 ]] && { echo "darkwarden did not become healthy"; exit 1; }
done
echo "▎ darkwarden healthy"

# 4. Operator mints a join token for "vibe-e2e" with the fleet loop capabilities.
JOIN_JSON="$(curl -sf --cacert "$CA_DIR/ca.crt" -H "Authorization: Bearer op-e2e" \
  -H 'Content-Type: application/json' \
  -d '{"name":"vibe-e2e","capabilities":["loop:execute","tools:read","tools:write","tools:exec"]}' \
  "$URL/join-tokens")"
JOIN_TOKEN="$(printf '%s' "$JOIN_JSON" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).join_token)')"
[[ -n "$JOIN_TOKEN" ]] || { echo "failed to mint join token: $JOIN_JSON"; exit 1; }
echo "▎ minted join token for vibe-e2e"

# 5. Drive the real authority with vibe's TS client.
echo "▎ running TS client integration test against the live authority"
( cd "$VIBE_DIR" && \
  DW_E2E_URL="$URL" DW_E2E_CA="$CA_DIR/ca.crt" DW_E2E_JOIN_TOKEN="$JOIN_TOKEN" \
  npx vitest run src/main/fleet/darkwarden-client.integration.test.ts )

# 6. Operator revoke → identity lands on the denylist (the reaper's kill signal).
echo "▎ revoking vibe-e2e and checking the denylist"
curl -sf --cacert "$CA_DIR/ca.crt" -H "Authorization: Bearer op-e2e" \
  -H 'Content-Type: application/json' -d '{"name":"vibe-e2e","reason":"e2e"}' \
  "$URL/revoke" >/dev/null
DENY_JSON="$(curl -sf --cacert "$CA_DIR/ca.crt" -H "Authorization: Bearer op-e2e" "$URL/denylist")"
printf '%s' "$DENY_JSON" | node -e '
  const d = JSON.parse(require("fs").readFileSync(0,"utf8"));
  const names = (d.denylist||[]).map(e=>e.name);
  if (!names.includes("vibe-e2e")) { console.error("FAIL: vibe-e2e not on denylist:", JSON.stringify(d)); process.exit(1); }
  console.log("▎ PASS: vibe-e2e is on the denylist →", JSON.stringify(names));
'

echo "✓ fleet E2E complete — identity, attenuated delegation, and revoke→denylist all proven against a real darkwarden"
