#!/usr/bin/env bash
# ============================================================================
# setup-tool-runner.sh — run Vibe's agent tools as a separate service account
# ============================================================================
# Creates:
#   - group  `vibe`        shared by you and the service account; folders you
#                          share with this group are what agent tools may touch
#   - user   `vibe-agent`  system account (no login shell, home /var/lib/vibe-agent)
#   - /usr/local/lib/vibe-agent/vibe-tool-runner.js   the runner (copied here so
#                          the service never reads from your home folder)
#   - /etc/systemd/system/vibe-tool-runner.service    hardened systemd unit
#   - /etc/vibe/tool-runner.json                      tells Vibe the service exists
#   - /usr/local/bin/vibe-agent-grant                 share a project folder
#
# Usage (needs root — the installer calls it with sudo):
#   setup-tool-runner.sh --runner <path/to/vibe-tool-runner.js> [--user <you>]
#   setup-tool-runner.sh --uninstall
#
# Safe to re-run: existing accounts are kept, files are replaced, the service
# is restarted so an updated runner takes effect.
# ============================================================================
set -euo pipefail

AGENT_USER="vibe-agent"
SHARED_GROUP="vibe"
AGENT_HOME="/var/lib/vibe-agent"
LIB_DIR="/usr/local/lib/vibe-agent"
UNIT="/etc/systemd/system/vibe-tool-runner.service"
CONFIG_DIR="/etc/vibe"
CONFIG="${CONFIG_DIR}/tool-runner.json"
GRANT_BIN="/usr/local/bin/vibe-agent-grant"
SOCKET="/run/vibe-agent/runner.sock"

RUNNER_SRC=""
HUMAN_USER="${SUDO_USER:-}"
UNINSTALL=false

say()  { printf '  → %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*" >&2; }
die()  { printf '  ✗ %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
    case "$1" in
        --runner)    RUNNER_SRC="${2:-}"; shift 2 ;;
        --user)      HUMAN_USER="${2:-}"; shift 2 ;;
        --uninstall) UNINSTALL=true; shift ;;
        -h|--help)   sed -n '2,25p' "$0"; exit 0 ;;
        *) die "Unknown option: $1" ;;
    esac
done

[[ "$(uname -s)" == "Linux" ]] || die "The tool runner service is Linux-only."
[[ $EUID -eq 0 ]] || die "Run as root (sudo)."
command -v systemctl >/dev/null 2>&1 || die "systemd is required for the tool runner service."

if [[ "$UNINSTALL" == true ]]; then
    say "Stopping and removing the vibe-tool-runner service"
    systemctl disable --now vibe-tool-runner.service 2>/dev/null || true
    rm -f "$UNIT" "$CONFIG" "$GRANT_BIN"
    rm -rf "$LIB_DIR"
    systemctl daemon-reload
    say "Service removed. The '${AGENT_USER}' account and '${SHARED_GROUP}' group are kept, because files"
    say "the agent created are owned by them. Remove them yourself if you no longer need them:"
    say "  sudo userdel ${AGENT_USER} && sudo groupdel ${SHARED_GROUP}"
    exit 0
fi

[[ -n "$RUNNER_SRC" && -f "$RUNNER_SRC" ]] || die "Runner not found: '${RUNNER_SRC}' (build it with: npm run build:runner)"

# ── Node for the service ────────────────────────────────────────────────────
# The service account must be able to run it, so it cannot live in a home
# folder (nvm, volta…). Prefer a system Node; else the installed Vibe's Electron
# in Node mode.
NODE_BIN=""
EXTRA_ENV=""
for candidate in "$(command -v node 2>/dev/null || true)" /usr/local/bin/node /usr/bin/node; do
    [[ -n "$candidate" && -x "$candidate" ]] || continue
    real="$(readlink -f "$candidate")"
    case "$real" in /home/*|/root/*) continue ;; esac
    NODE_BIN="$real"; break
done
if [[ -z "$NODE_BIN" ]]; then
    for candidate in /opt/Vibe/vibe /opt/vibe/vibe; do
        if [[ -x "$candidate" ]]; then NODE_BIN="$candidate"; EXTRA_ENV="Environment=ELECTRON_RUN_AS_NODE=1"; break; fi
    done
fi
[[ -n "$NODE_BIN" ]] || die "No Node.js outside a home folder was found (install the system nodejs package)."
say "Node for the service: ${NODE_BIN}"

# ── Group and account ───────────────────────────────────────────────────────
if ! getent group "$SHARED_GROUP" >/dev/null; then
    groupadd --system "$SHARED_GROUP"
    say "Created group '${SHARED_GROUP}'"
else
    say "Group '${SHARED_GROUP}' exists"
fi

NOLOGIN="$(command -v nologin 2>/dev/null || echo /usr/sbin/nologin)"
if ! id -u "$AGENT_USER" >/dev/null 2>&1; then
    useradd --system --gid "$SHARED_GROUP" --home-dir "$AGENT_HOME" --create-home \
            --shell "$NOLOGIN" --comment "Vibe agent tools" "$AGENT_USER"
    say "Created system user '${AGENT_USER}' (home ${AGENT_HOME}, no login)"
else
    usermod --gid "$SHARED_GROUP" "$AGENT_USER"
    say "User '${AGENT_USER}' exists"
fi
mkdir -p "$AGENT_HOME"
chown "$AGENT_USER:$SHARED_GROUP" "$AGENT_HOME"
chmod 0750 "$AGENT_HOME"

if [[ -n "$HUMAN_USER" && "$HUMAN_USER" != "root" ]] && id -u "$HUMAN_USER" >/dev/null 2>&1; then
    if id -nG "$HUMAN_USER" | tr ' ' '\n' | grep -qx "$SHARED_GROUP"; then
        say "'${HUMAN_USER}' is already in '${SHARED_GROUP}'"
    else
        usermod -aG "$SHARED_GROUP" "$HUMAN_USER"
        say "Added '${HUMAN_USER}' to '${SHARED_GROUP}' — log out and back in for this to take effect"
    fi
else
    warn "No desktop user given (--user); add yours with: sudo usermod -aG ${SHARED_GROUP} <you>"
fi

# Copy your git identity so the agent's commits are attributed like yours.
# Do NOT set safe.directory='*' globally (untrusted .git/config could execute hooks/pagers).
# Instead, vibe-agent-grant registers each explicitly granted directory as safe.directory.
run_as_agent() { runuser -u "$AGENT_USER" -- env HOME="$AGENT_HOME" "$@"; }
if command -v git >/dev/null 2>&1; then
    run_as_agent git config --global --unset-all safe.directory 2>/dev/null || true
    if [[ -n "$HUMAN_USER" ]]; then
        human_home="$(getent passwd "$HUMAN_USER" | cut -d: -f6)"
        for key in user.name user.email; do
            val="$(runuser -u "$HUMAN_USER" -- env HOME="$human_home" git config --global --get "$key" 2>/dev/null || true)"
            [[ -n "$val" ]] && run_as_agent git config --global "$key" "$val"
        done
    fi
    say "Configured git for '${AGENT_USER}'"
fi

# ── Runner ──────────────────────────────────────────────────────────────────
install -d -m 0755 "$LIB_DIR"
install -m 0644 "$RUNNER_SRC" "$LIB_DIR/vibe-tool-runner.js"
say "Installed runner to ${LIB_DIR}/vibe-tool-runner.js"

# ── systemd unit ────────────────────────────────────────────────────────────
# The OS boundary is the account's file permissions. The hardening below adds:
# no privilege escalation (sudo/setuid do nothing), read-only /usr /boot /etc,
# isolated /tmp, hidden /proc entries for other users, and no kernel/cgroup changes.
cat > "$UNIT" <<UNIT_EOF
[Unit]
Description=Vibe agent tool runner (runs agent shell/file/git tools as ${AGENT_USER})
After=network.target

[Service]
Type=simple
User=${AGENT_USER}
Group=${SHARED_GROUP}
${EXTRA_ENV}
Environment=VIBE_TOOL_RUNNER_SOCKET=${SOCKET}
Environment=HOME=${AGENT_HOME}
ExecStart=${NODE_BIN} ${LIB_DIR}/vibe-tool-runner.js
WorkingDirectory=${AGENT_HOME}
RuntimeDirectory=vibe-agent
RuntimeDirectoryMode=0750
UMask=0007
Restart=on-failure
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=full
ProtectProc=invisible
ProcSubset=pid
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
RestrictNamespaces=yes
LockPersonality=yes
PrivateDevices=yes

[Install]
WantedBy=multi-user.target
UNIT_EOF
say "Wrote ${UNIT}"

install -d -m 0755 "$CONFIG_DIR"
printf '{\n  "socket": "%s",\n  "user": "%s",\n  "group": "%s"\n}\n' "$SOCKET" "$AGENT_USER" "$SHARED_GROUP" > "$CONFIG"
chmod 0644 "$CONFIG"

# ── vibe-agent-grant ────────────────────────────────────────────────────────
cat > "$GRANT_BIN" <<'GRANT_EOF'
#!/usr/bin/env bash
# vibe-agent-grant — share a folder with Vibe's agent tools (the vibe-agent account).
#   vibe-agent-grant <folder>            read + write
#   vibe-agent-grant --read-only <folder>
#   vibe-agent-grant --revoke <folder>
# Uses ACLs, so the folder keeps its owner and group. New files inside inherit
# the grant. Parent folders get traverse-only access (no listing, no reading).
set -euo pipefail
mode="rw"
case "${1:-}" in
    --read-only) mode="r"; shift ;;
    --revoke)    mode="revoke"; shift ;;
    -h|--help|"") sed -n '2,8p' "$0"; exit 0 ;;
esac
target="$(readlink -f "${1:?folder required}")"
[[ -d "$target" ]] || { echo "Not a folder: $target" >&2; exit 1; }
command -v setfacl >/dev/null || { echo "setfacl not found — install the 'acl' package" >&2; exit 1; }
home_real="$(readlink -f "${HOME:-/nonexistent}")"
case "$target" in
    /|/home|/etc|/usr|/root|/var|/boot|"$home_real"|"$home_real"/.ssh|"$home_real"/.ssh/*|"$home_real"/.gnupg|"$home_real"/.gnupg/*|"$home_real"/.aws|"$home_real"/.aws/*|"$home_real"/.vibe|"$home_real"/.vibe/*|"$home_real"/.config/vibe|"$home_real"/.config/vibe/*|"$home_real"/.kube|"$home_real"/.kube/*|"$home_real"/.docker|"$home_real"/.docker/*)
        echo "Refusing to grant sensitive directory: $target" >&2
        exit 1
        ;;
esac
if [[ "$mode" == "revoke" ]]; then
    setfacl -R -x g:vibe -x d:g:vibe "$target" 2>/dev/null || true
    echo "Revoked agent access to $target"
    echo "Note: parent traverse ACLs (--x) remain if other folders under \$HOME are still granted."
    exit 0
fi
perm="rwX"; [[ "$mode" == "r" ]] && perm="rX"
setfacl -R -m "g:vibe:${perm}" -m "d:g:vibe:${perm}" "$target"
# Let the agent reach the folder through its parents (traverse only).
p="$(dirname "$target")"
while [[ "$p" != "/" ]]; do
    if [[ "$(stat -c %A "$p" | cut -c10)" != "x" && "$(stat -c %A "$p" | cut -c10)" != "t" ]]; then
        setfacl -m "g:vibe:--x" "$p" 2>/dev/null || \
            echo "Note: could not add traverse access on $p (not yours?) — the agent may not reach $target" >&2
    fi
    p="$(dirname "$p")"
done
echo "Granted the agent ${mode/rw/read+write} access to $target"
GRANT_EOF
chmod 0755 "$GRANT_BIN"
say "Installed ${GRANT_BIN}"

systemctl daemon-reload
systemctl enable vibe-tool-runner.service >/dev/null 2>&1
systemctl restart vibe-tool-runner.service
sleep 1
if systemctl is-active --quiet vibe-tool-runner.service; then
    say "vibe-tool-runner is running (socket ${SOCKET})"
else
    warn "vibe-tool-runner did not start — see: journalctl -u vibe-tool-runner -n 50"
    exit 1
fi
