#!/usr/bin/env bash
# ============================================================================
# Vibe — One-Command Setup Wizard
# ============================================================================
# Supports: Arch Linux, Kali Linux, Ubuntu, Debian, Pop!_OS, Fedora
# macOS: native desktop. Windows: install.ps1 or Linux setup under WSL.
#
# Usage:
#   ./install.sh               Full install (default; non-interactive)
#   ./install.sh --interactive Wizard with prompts
#   ./install.sh --minimal     Core dependencies only
#   ./install.sh --with-ollama Also install/configure Ollama
#   ./install.sh --no-comfyui  Skip local ComfyUI Media Studio setup
#   ./install.sh --help        Show usage
# ============================================================================

set -euo pipefail

# ─── Constants ───────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "$(uname -s)" == Darwin ]]; then
    cd "$SCRIPT_DIR"
    for arg in "$@"; do
        case "$arg" in
            --minimal) ;;
            --help|-h) echo "macOS desktop: npm run setup [-- --minimal]. Launch with npm start."; exit 0 ;;
            *) echo "Unsupported macOS setup option: $arg" >&2; exit 2 ;;
        esac
    done
    for cmd in node npm python3; do
        command -v "$cmd" >/dev/null || { echo "Missing $cmd. Install Node.js 24 with npm and Python 3." >&2; exit 1; }
    done
    node -e 'if (parseInt(process.versions.node) < 22 || (parseInt(process.versions.node) === 22 && +process.versions.node.split(".")[1] < 12)) process.exit(1)' || {
        echo "Use Node.js 22.12 or newer (24 recommended)." >&2; exit 1;
    }
    xcrun --find clang >/dev/null || { echo "Install Xcode Command Line Tools with xcode-select --install." >&2; exit 1; }
    PUPPETEER_SKIP_DOWNLOAD=true npm run setup:desktop
    echo "Vibe built. Run npm start from the checkout."
    exit 0
fi

# Single source of truth: package.json version (no duplicate VERSION file).
VIBE_VERSION="v$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${SCRIPT_DIR}/package.json" 2>/dev/null | head -1)"
[ "$VIBE_VERSION" = "v" ] && VIBE_VERSION="v0.0.0"
NODE_MIN_MAJOR=20
NODE_MAX_MAJOR=22
ZIG_VERSION="${ZIG_VERSION:-0.15.2}"
REQUIRED_CMDS_BUILD=(g++ make python3)
OLLAMA_MODELS_RECOMMENDED=(
    "qwen3-coder"
    "devstral"
    "nomic-embed-text"
)
OLLAMA_MODELS_OPTIONAL=(
    "qwen3.5"
    "magistral"
    "llama-scout"
)
LOG_FILE="${SCRIPT_DIR}/.install.log"
TOTAL_PHASES=14
CURRENT_PHASE=0

# ─── Colors & Output ────────────────────────────────────────────────────────

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
MAGENTA='\033[0;35m'
BOLD='\033[1m'
DIM='\033[2m'
NC='\033[0m'

info()    { printf "${BLUE}[INFO]${NC}    %s\n" "$*"; }
success() { printf "${GREEN}[  OK]${NC}    %s\n" "$*"; }
warn()    { printf "${YELLOW}[WARN]${NC}    %s\n" "$*"; }
error()   { printf "${RED}[FAIL]${NC}    %s\n" "$*"; }
substep() { printf "${DIM}  →${NC} %s\n" "$*"; }

step() {
    ((CURRENT_PHASE++)) || true
    local pct=$(( (CURRENT_PHASE * 100) / TOTAL_PHASES ))
    if [[ $pct -gt 100 ]]; then pct=100; fi
    local filled=$(( pct / 5 ))
    local empty=$(( 20 - filled ))
    printf "\n${BOLD}${CYAN}━━━ Phase %d/%d: %s ━━━${NC}\n" "$CURRENT_PHASE" "$TOTAL_PHASES" "$*"
    local bar_fill="" bar_empty=""
    local i
    for ((i=0; i<filled; i++)); do bar_fill+="█"; done
    for ((i=0; i<empty; i++)); do bar_empty+="░"; done
    printf "${DIM}  [${GREEN}%s${DIM}%s${NC}${DIM}] %d%%${NC}\n\n" "$bar_fill" "$bar_empty" "$pct"
}

banner() {
    printf "\n"
    printf "${MAGENTA}${BOLD}"
    printf "   ╔═══════════════════════════════════════════════════════╗\n"
    printf "   ║               Vibe %s — Installer                 ║\n" "${VIBE_VERSION}"
    printf "   ║          Local-First AI Coding IDE for Linux          ║\n"
    printf "   ╚═══════════════════════════════════════════════════════╝${NC}\n"
    printf "\n"
}

# ─── Logging ─────────────────────────────────────────────────────────────────

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG_FILE"
}

# ─── Spinner / Progress ─────────────────────────────────────────────────────
#
# IMPORTANT: No tput civis/cnorm — hiding the cursor causes invisible prompts
# if a subsequent ask_* function runs before cursor is restored.

SPINNER_CHARS='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'

spinner() {
    local pid="$1"
    local msg="$2"
    local start_time
    start_time="$(date +%s)"
    local i=0

    while kill -0 "$pid" 2>/dev/null; do
        local now
        now="$(date +%s)"
        local elapsed=$(( now - start_time ))
        local mins=$(( elapsed / 60 ))
        local secs=$(( elapsed % 60 ))
        local char="${SPINNER_CHARS:$((i % ${#SPINNER_CHARS})):1}"
        printf "\r${CYAN}  %s${NC} %s ${DIM}(%dm %02ds)${NC}    " "$char" "$msg" "$mins" "$secs"
        ((i++)) || true
        sleep 0.2
    done

    # Clear spinner line
    printf "\r%-80s\r" ""

    wait "$pid" 2>/dev/null
    return $?
}

# Run a command silently with a spinner. Output goes to log file only.
# Usage: run_with_spinner "message" command arg1 arg2 ...
run_with_spinner() {
    local msg="$1"
    shift
    log "CMD: $*"
    "$@" >> "$LOG_FILE" 2>&1 &
    local cmd_pid=$!
    local rc=0
    spinner "$cmd_pid" "$msg" || rc=$?
    if [[ $rc -eq 0 ]]; then
        log "CMD OK: $*"
    else
        log "CMD FAIL (rc=$rc): $*"
    fi
    return $rc
}

# Run a command with live output visible to user. For commands that have
# their own progress (npm install, ollama pull, pwndbg setup).
# Uses a temp file for reliable exit code capture.
run_with_output() {
    local msg="$1"
    shift
    log "CMD: $*"
    printf "${CYAN}  ▶${NC} %s\n" "$msg"
    printf "${DIM}  ┌─────────────────────────────────────────────${NC}\n"
    local start_time
    start_time="$(date +%s)"

    local rc_file
    rc_file="$(mktemp)"

    # Run command, show output, and capture exit code reliably
    ( "$@" 2>&1; echo $? > "$rc_file" ) | while IFS= read -r line; do
        printf "${DIM}  │${NC} %s\n" "$line"
        echo "$line" >> "$LOG_FILE"
    done

    local rc
    rc="$(cat "$rc_file" 2>/dev/null)" || rc=1
    rm -f "$rc_file"

    local now
    now="$(date +%s)"
    local elapsed=$(( now - start_time ))
    local mins=$(( elapsed / 60 ))
    local secs=$(( elapsed % 60 ))
    printf "${DIM}  └──── completed in %dm %02ds ─────────────────${NC}\n" "$mins" "$secs"

    if [[ "$rc" -eq 0 ]]; then
        log "CMD OK: $*"
    else
        log "CMD FAIL (rc=$rc): $*"
    fi
    return "$rc"
}

# ─── Prompts ─────────────────────────────────────────────────────────────────
#
# CRITICAL: All prompt output goes to /dev/tty, NOT stdout.
# These functions are called inside $() subshells — stdout is captured.
# If prompts go to stdout, the user never sees them and it looks like a hang.
# Only the ANSWER goes to stdout (for the $() to capture).

ask_yn() {
    local prompt="$1"
    local default="${2:-y}"
    if [[ "$MODE" == "auto" ]]; then
        echo "$default"
        return
    fi
    if [[ "$MODE" == "minimal" ]]; then
        echo "n"
        return
    fi
    local yn_hint
    if [[ "$default" == "y" ]]; then
        yn_hint="[Y/n]"
    else
        yn_hint="[y/N]"
    fi
    printf "${BOLD}  ? ${NC}%s %s " "$prompt" "$yn_hint" > /dev/tty
    local answer
    read -r answer < /dev/tty
    answer="${answer:-$default}"
    echo "${answer,,}"
}

ask_choice() {
    local prompt="$1"
    shift
    local options=("$@")
    if [[ "$MODE" != "interactive" ]]; then
        echo "1"
        return
    fi
    {
        printf "\n${BOLD}  ? ${NC}%s\n" "$prompt"
        local i=1
        for opt in "${options[@]}"; do
            printf "    ${CYAN}%d)${NC} %s\n" "$i" "$opt"
            ((i++))
        done
        printf "\n  ${DIM}Enter choice [1-%d]:${NC} " "${#options[@]}"
    } > /dev/tty
    local choice
    read -r choice < /dev/tty
    if [[ "$choice" =~ ^[0-9]+$ ]] && [[ $choice -ge 1 ]] && [[ $choice -le ${#options[@]} ]]; then
        echo "$choice"
    else
        echo "1"
    fi
}

ask_select() {
    local prompt="$1"
    shift
    local options=("$@")
    if [[ "$MODE" == "auto" ]]; then
        echo "all"
        return
    fi
    if [[ "$MODE" == "minimal" ]]; then
        echo "s"
        return
    fi
    {
        printf "\n${BOLD}  ? ${NC}%s\n" "$prompt"
        local i=1
        for opt in "${options[@]}"; do
            printf "    ${CYAN}%d)${NC} %s\n" "$i" "$opt"
            ((i++))
        done
        printf "    ${CYAN}a)${NC} All of the above\n"
        printf "    ${CYAN}s)${NC} Skip\n"
        printf "  ${DIM}Enter choices (e.g. 1 3, a for all, s to skip):${NC} "
    } > /dev/tty
    local choices
    read -r choices < /dev/tty
    echo "$choices"
}

ask_text() {
    local prompt="$1"
    local default="${2:-}"
    if [[ "$MODE" != "interactive" ]]; then
        echo "$default"
        return
    fi
    if [[ -n "$default" ]]; then
        printf "${BOLD}  ? ${NC}%s ${DIM}[%s]${NC}: " "$prompt" "$default" > /dev/tty
    else
        printf "${BOLD}  ? ${NC}%s: " "$prompt" > /dev/tty
    fi
    local answer
    read -r answer < /dev/tty
    echo "${answer:-$default}"
}

# ─── Detection ───────────────────────────────────────────────────────────────

DISTRO=""
DISTRO_FAMILY=""
PKG_MGR=""
IS_WSL=false
NEEDS_SUDO=true
OLLAMA_WANTED="false"

detect_system() {
    step "Detecting System"

    # WSL detection
    if grep -qi microsoft /proc/version 2>/dev/null; then
        IS_WSL=true
        warn "Windows Subsystem for Linux detected"
        info "Full Linux setup will proceed inside WSL"
        info "For native Windows, see INSTALL.md (lowest priority)"
    fi

    # OS detection via /etc/os-release
    if [[ -f /etc/os-release ]]; then
        # shellcheck source=/dev/null
        source /etc/os-release
        DISTRO="${ID:-unknown}"
        local id_like="${ID_LIKE:-}"

        case "$DISTRO" in
            arch|endeavouros|manjaro|garuda|cachyos)
                DISTRO_FAMILY="arch"
                PKG_MGR="pacman"
                ;;
            kali)
                DISTRO_FAMILY="debian"
                PKG_MGR="apt"
                ;;
            ubuntu|pop|linuxmint|elementary|zorin)
                DISTRO_FAMILY="ubuntu"
                PKG_MGR="apt"
                ;;
            debian)
                DISTRO_FAMILY="debian"
                PKG_MGR="apt"
                ;;
            fedora|nobara)
                DISTRO_FAMILY="fedora"
                PKG_MGR="dnf"
                ;;
            *)
                if echo "$id_like" | grep -q "arch"; then
                    DISTRO_FAMILY="arch"
                    PKG_MGR="pacman"
                elif echo "$id_like" | grep -q "ubuntu\|debian"; then
                    DISTRO_FAMILY="debian"
                    PKG_MGR="apt"
                elif echo "$id_like" | grep -q "fedora"; then
                    DISTRO_FAMILY="fedora"
                    PKG_MGR="dnf"
                else
                    error "Unsupported distribution: $DISTRO ($id_like)"
                    error "Supported: Arch, Kali, Ubuntu, Debian, Fedora and derivatives"
                    exit 1
                fi
                ;;
        esac
    else
        error "Cannot detect OS: /etc/os-release not found"
        exit 1
    fi

    # sudo check
    if [[ $EUID -eq 0 ]]; then
        NEEDS_SUDO=false
        warn "Running as root — sudo will not be used"
    elif ! command -v sudo &>/dev/null; then
        error "sudo is not installed and you are not root"
        error "Install sudo or run as root: su -c './install.sh'"
        exit 1
    fi

local pretty_name
    pretty_name="$(grep PRETTY_NAME /etc/os-release 2>/dev/null | cut -d'"' -f2)" || pretty_name="$DISTRO"
    success "Detected: ${pretty_name} (family: ${DISTRO_FAMILY}, pkg: ${PKG_MGR})"
    [[ "$IS_WSL" == true ]] && info "Environment: WSL"
    log "System: distro=$DISTRO family=$DISTRO_FAMILY pkg=$PKG_MGR wsl=$IS_WSL"
}

check_dns() {
    local nameservers
    nameservers="$(grep '^nameserver' /etc/resolv.conf 2>/dev/null || true)"

    if [[ -z "$nameservers" ]]; then
        warn "/etc/resolv.conf has no nameserver entries — DNS may fail for builds."
        warn "Configure DNS manually (e.g. via systemd-resolved or NetworkManager) if downloads fail."
    elif echo "$nameservers" | grep -q '::1'; then
        warn "/etc/resolv.conf points to ::1 (IPv6 loopback) — if IPv6 is disabled, configure an IPv4 resolver."
    fi

    # Connectivity probe across the hosts the install actually uses. Non-fatal:
    # apt may work behind a proxy that blocks github, and individual downloads
    # surface their own errors later — so this only warns, it never halts setup.
    local net_ok=false host
    for host in https://github.com https://registry.npmjs.org https://pypi.org; do
        if curl -sf --connect-timeout 5 --max-time 10 "$host" &>/dev/null; then net_ok=true; break; fi
    done
    if [[ "$net_ok" == true ]]; then
        success "Network connectivity OK"
    else
        warn "Could not reach github.com / npm / pypi over HTTPS — downloads may fail."
        warn "If you are behind a proxy, export http_proxy/https_proxy before re-running."
        warn "Otherwise check connectivity and /etc/resolv.conf, then re-run: ./install.sh"
    fi
}

# ─── Package Installation Helpers ───────────────────────────────────────────

_sudo() {
    if [[ "$NEEDS_SUDO" == true ]]; then
        sudo "$@"
    else
        "$@"
    fi
}

pkg_install() {
    local packages=("$@")
    log "Installing packages: ${packages[*]}"
    case "$PKG_MGR" in
        pacman)
            _sudo pacman -S --noconfirm --needed "${packages[@]}"
            ;;
        apt)
            _sudo apt-get install -y "${packages[@]}"
            ;;
        dnf)
            _sudo dnf install -y "${packages[@]}"
            ;;
    esac
}

pkg_update() {
    log "Updating package lists"
    case "$PKG_MGR" in
        pacman) _sudo pacman -Sy ;;
        apt)    _sudo apt-get update ;;
        dnf)    _sudo dnf check-update || true ;;
    esac
}

# ─── Phase 1: System Dependencies ───────────────────────────────────────────

install_system_deps() {
    step "System Dependencies"

    # Package managers may need sudo password — run directly (not in spinner
    # background) so the sudo password prompt is visible to the user.
    info "Updating package lists..."
    if [[ "$PKG_MGR" == "apt" ]]; then
        # Check for packagekitd lock
        if pgrep -x packagekitd >/dev/null; then
            warn "packagekitd is running (software updater) — waiting for lock to release..."
            while fuser /var/lib/apt/lists/lock >/dev/null 2>&1 ; do sleep 1; done
        fi
    fi
    if pkg_update >> "$LOG_FILE" 2>&1; then
        success "Package lists updated"
    else
        warn "Package list update had warnings (continuing)"
    fi

    info "Installing C/C++ toolchain, Python 3, and build tools..."
    case "$DISTRO_FAMILY" in
        arch)
            local fuse_pkg="fuse3"
            if pacman -Qi fuse2 &>/dev/null 2>&1; then
                fuse_pkg="fuse2"
            elif pacman -Si fuse2 &>/dev/null 2>&1; then
                fuse_pkg="fuse2"
            fi

            if run_with_spinner "Installing base-devel, python, curl, git, bubblewrap, ${fuse_pkg}" \
                pkg_install base-devel python python-pip openssl curl git bubblewrap "${fuse_pkg}"; then
                success "Arch packages installed"
            else
                warn "Some packages may have failed — checking..."
            fi
            ;;
        debian|ubuntu)
            local fuse_pkg=""
            for candidate in libfuse3-3 fuse3 libfuse2; do
                if apt-cache show "$candidate" &>/dev/null 2>&1; then
                    fuse_pkg="$candidate"
                    break
                fi
            done

            if run_with_spinner "Installing build-essential, python3, curl, git, bubblewrap, dev libs, deb tools" \
                pkg_install build-essential python3 python3-pip python3-venv \
                            libssl-dev libffi-dev python3-dev make g++ libc6-dev \
                            curl git bubblewrap${fuse_pkg:+ }${fuse_pkg} fakeroot dpkg-dev; then
                success "Debian/Ubuntu packages installed"
            else
                warn "Some packages may have failed — checking..."
            fi
            ;;
        fedora)
            if run_with_spinner "Installing gcc, python3, curl, git, bubblewrap, dev libs" \
                pkg_install gcc gcc-c++ make python3 python3-pip python3-devel \
                            openssl-devel libffi-devel curl git bubblewrap fuse-libs; then
                success "Fedora packages installed"
            else
                warn "Some packages may have failed — checking..."
            fi
            ;;
    esac

    # Verify critical commands
    local missing=()
    for cmd in "${REQUIRED_CMDS_BUILD[@]}"; do
        if ! command -v "$cmd" &>/dev/null; then
            missing+=("$cmd")
        fi
    done

    if [[ ${#missing[@]} -gt 0 ]]; then
        error "Missing required commands after install: ${missing[*]}"
        error "Please install them manually and re-run setup"
        exit 1
    fi

    # Install optional FFmpeg separately so repo/mirror issues never block core packages.
    if command -v ffmpeg &>/dev/null && command -v ffprobe &>/dev/null; then
        success "FFmpeg already installed ($(ffmpeg -version 2>/dev/null | head -1))"
    else
        local ffmpeg_pkg="ffmpeg"
        if [[ "$DISTRO_FAMILY" == "fedora" ]]; then
            if dnf info ffmpeg &>/dev/null 2>&1; then
                ffmpeg_pkg="ffmpeg"
            elif dnf info ffmpeg-free &>/dev/null 2>&1; then
                ffmpeg_pkg="ffmpeg-free"
            else
                ffmpeg_pkg=""
            fi
        fi

        if [[ -n "$ffmpeg_pkg" ]]; then
            if run_with_spinner "Installing optional FFmpeg (${ffmpeg_pkg}) for Media Studio" \
                pkg_install "$ffmpeg_pkg"; then
                if command -v ffmpeg &>/dev/null && command -v ffprobe &>/dev/null; then
                    success "FFmpeg verified ($(ffmpeg -version 2>/dev/null | head -1))"
                else
                    warn "Installed ${ffmpeg_pkg}, but ffmpeg/ffprobe not both on PATH"
                fi
            else
                warn "Optional FFmpeg (${ffmpeg_pkg}) installation failed — Media Studio video/image editing will be unavailable until ffmpeg is installed"
            fi
        else
            warn "No FFmpeg package found in configured repositories — Media Studio video/image editing will be unavailable until ffmpeg is installed"
        fi
    fi

    success "System build dependencies verified"
}

# ─── Phase 2: Node.js ───────────────────────────────────────────────────────

install_nodejs() {
    step "Node.js"

    local node_version=""
    local node_major=0

    local node_path=""
    if command -v node &>/dev/null; then
        node_path="$(which node)"
        node_version="$(node --version)"
        node_major="${node_version#v}"
        node_major="${node_major%%.*}"
        info "Found Node.js ${node_version} at ${node_path} (major: ${node_major})"
    fi

    # Check nodejs binary as well (sometimes node is an old link or nvm-provided)
    local nodejs_major=0
    if command -v nodejs &>/dev/null; then
        local nodejs_v
        nodejs_v="$(nodejs --version)"
        nodejs_major="${nodejs_v#v}"
        nodejs_major="${nodejs_major%%.*}"
        info "Found nodejs binary ${nodejs_v} (major: ${nodejs_major})"
    fi

    # Use the higher of the two detected versions
    local detected_major=$(( node_major > nodejs_major ? node_major : nodejs_major ))

    # Node v23+ has breaking V8 changes that prevent native addons (better-sqlite3,
    # node-pty) from compiling. Electron bundles its own runtime — this ceiling is
    # for the system Node used by npm install / node-gyp.
    if [[ $detected_major -gt $NODE_MAX_MAJOR ]]; then
        warn "Node.js v${detected_major} exceeds v${NODE_MAX_MAJOR} LTS ceiling — native addons won't compile"
        info "Auto-fixing: replacing incompatible Node.js with v${NODE_MAX_MAJOR} LTS..."

        case "$DISTRO_FAMILY" in
            arch)
                _sudo pacman -Rdd --noconfirm nodejs 2>/dev/null || true
                if run_with_spinner "Installing Node.js v22 LTS" pkg_install nodejs-lts-jod npm; then
                    success "Replaced Node.js v${detected_major} with v22 LTS (nodejs-lts-jod)"
                elif run_with_spinner "Fallback: Node.js v20 LTS" pkg_install nodejs-lts-iron npm; then
                    success "Replaced Node.js v${detected_major} with v20 LTS (nodejs-lts-iron)"
                else
                    error "Could not install any LTS Node.js package"
                    exit 1
                fi
                hash -r
                if ! command -v node &>/dev/null; then
                    local lts_bin=""
                    for lts_cmd in nodejs-lts-jod nodejs-lts-iron; do
                        if command -v "$lts_cmd" &>/dev/null; then
                            lts_bin="$(which "$lts_cmd")"
                            break
                        fi
                    done
                    if [[ -n "$lts_bin" ]]; then
                        _sudo ln -sf "$lts_bin" /usr/local/bin/node
                        info "Created 'node' symlink → ${lts_bin}"
                    fi
                fi
                ;;
            debian|ubuntu)
                if command -v npm &>/dev/null; then
                    warn "Distro apt provides Node.js v${detected_major} (no separate v${NODE_MAX_MAJOR} apt package available) — continuing with v${detected_major}"
                elif pkg_install nodejs npm; then
                    success "Installed npm via apt"
                else
                    error "Failed to install Node.js/npm via apt"
                    exit 1
                fi
                ;;
            fedora)
                if run_with_spinner "Enabling Node.js v${NODE_MAX_MAJOR} dnf module" _sudo dnf module enable -y "nodejs:${NODE_MAX_MAJOR}" \
                   && run_with_spinner "Installing Node.js v${NODE_MAX_MAJOR} via dnf" _sudo dnf install -y nodejs npm; then
                    success "Installed Node.js v${NODE_MAX_MAJOR} LTS via dnf module (alongside v${detected_major})"
                    if command -v alternatives &>/dev/null; then
                        local node22_path="/usr/bin/node"
                        if [[ -x "$node22_path" ]]; then
                            local node22_version
                            node22_version="$($node22_path --version 2>/dev/null || echo "unknown")"
                            info "dnf installed ${node22_version} at ${node22_path}"
                            _sudo alternatives --set node "$node22_path" 2>/dev/null || true
                            success "Configured alternatives to prefer Node.js v${NODE_MAX_MAJOR}"
                        fi
                    fi
                else
                    error "Failed to install Node.js v${NODE_MAX_MAJOR} LTS via dnf"
                    exit 1
                fi
                ;;
            *)
                error "Node.js v${detected_major} is too new (max v${NODE_MAX_MAJOR}) and auto-fix not available for your distro"
                error "Please install Node.js v${NODE_MIN_MAJOR}-${NODE_MAX_MAJOR} LTS manually using your package manager"
                exit 1
                ;;
        esac

        hash -r
        node_version=""
        node_major=0
        if command -v node &>/dev/null; then
            node_path="$(which node)"
            node_version="$(node --version)"
            node_major="${node_version#v}"
            node_major="${node_major%%.*}"
        fi
        detected_major=$node_major
        info "Now using Node.js ${node_version:-unknown} (major: ${detected_major})"
    fi

    if [[ $detected_major -ge $NODE_MIN_MAJOR ]] && [[ $detected_major -le $NODE_MAX_MAJOR ]]; then
        success "Node.js meets requirement (v${NODE_MIN_MAJOR}-${NODE_MAX_MAJOR}, found v${detected_major})"
        return 0
    fi

    if [[ $detected_major -gt $NODE_MAX_MAJOR ]]; then
        warn "Proceeding with Node.js ${node_version:-v${detected_major}} (exceeds v${NODE_MAX_MAJOR} LTS ceiling — if native addons fail, switch to Node v${NODE_MAX_MAJOR} via nvm)"
        return 0
    fi

    if [[ -n "$node_version" ]]; then
        warn "Node.js ${node_version} is below minimum v${NODE_MIN_MAJOR}"
    else
        warn "Node.js is not installed"
    fi

    info "Installing Node.js v${NODE_MAX_MAJOR} LTS..."

    case "$DISTRO_FAMILY" in
        arch)
            # Arch's 'nodejs' package is the bleeding-edge Current release (v26+)
            # which breaks native addon compilation. Use 'nodejs-lts-jod' (v22) instead.
            if run_with_spinner "Installing Node.js v22 LTS via pacman" pkg_install nodejs-lts-jod npm; then
                success "Node.js v22 LTS installed via pacman"
            else
                warn "nodejs-lts-jod install failed — trying nodejs-lts-iron (v20)..."
                if run_with_spinner "Installing Node.js v20 LTS via pacman" pkg_install nodejs-lts-iron npm; then
                    success "Node.js v20 LTS installed via pacman"
                else
                    warn "LTS packages not available — falling back to nodejs package"
                    pkg_install nodejs npm
                fi
            fi
            if ! command -v node &>/dev/null && command -v nodejs-lts-jod &>/dev/null; then
                local lts_bin
                lts_bin="$(which nodejs-lts-jod 2>/dev/null || true)"
                if [[ -n "$lts_bin" ]]; then
                    _sudo ln -sf "$lts_bin" /usr/local/bin/node
                    info "Created 'node' symlink → ${lts_bin}"
                fi
            fi
            ;;
        debian|ubuntu)
            if pkg_install nodejs npm; then
                success "Installed Node.js via apt"
            else
                error "Failed to install Node.js via apt"
                exit 1
            fi
            ;;
        fedora)
            run_with_spinner "Enabling Node.js v${NODE_MAX_MAJOR} dnf module" _sudo dnf module enable -y "nodejs:${NODE_MAX_MAJOR}"
            run_with_spinner "Installing Node.js v${NODE_MAX_MAJOR} via dnf" _sudo dnf install -y nodejs npm
            ;;
    esac

    # Re-check via full path to bypass shell hash or nvm overrides if possible
    hash -r
    local final_node_v="none"
    local final_major=0
    
    if command -v node &>/dev/null; then
        final_node_v="$(node --version)"
        final_major="${final_node_v#v}"
        final_major="${final_major%%.*}"
    fi
    
    # Try /usr/bin/node specifically if nvm is masking it
    if [[ $final_major -lt $NODE_MIN_MAJOR ]] && [[ -x /usr/bin/node ]]; then
        final_node_v="$(/usr/bin/node --version)"
        final_major="${final_node_v#v}"
        final_major="${final_major%%.*}"
        if [[ $final_major -ge $NODE_MIN_MAJOR ]]; then
            warn "Active 'node' is still ${final_node_v} (potentially NVM-managed)."
            info "However, /usr/bin/node was successfully updated to version ${final_node_v}."
            return 0
        fi
    fi

    if [[ $final_major -ge $NODE_MIN_MAJOR ]] && [[ $final_major -le $NODE_MAX_MAJOR ]]; then
        success "Node.js ${final_node_v} installed successfully"
    elif [[ $final_major -ge $NODE_MIN_MAJOR ]]; then
        warn "Node.js ${final_node_v} was installed but exceeds v${NODE_MAX_MAJOR} — native addons may fail to compile"
        warn "Consider installing Node.js v${NODE_MAX_MAJOR} LTS instead"
    else
        error "Node.js ${final_node_v} still below v${NODE_MIN_MAJOR} after install"
        if echo "${node_path:-}" | grep -q "\.nvm"; then
            error "Conflicting version detected in NVM: ${node_path}"
            error "Please run: nvm install ${NODE_MAX_MAJOR} && nvm use ${NODE_MAX_MAJOR}"
        else
            error "Please install Node.js v${NODE_MIN_MAJOR}-${NODE_MAX_MAJOR} manually"
        fi
        exit 1
    fi
}

# ─── Phase 4: Zig Toolchain ─────────────────────────────────────────────────

_ensure_local_bin_on_path() {
    local local_bin="${HOME}/.local/bin"
    mkdir -p "${local_bin}"
    case ":${PATH}:" in
        *":${local_bin}:"*) ;;
        *) export PATH="${local_bin}:${PATH}" ;;
    esac

    local shell_rc=""
    if [[ -n "${ZSH_VERSION:-}" ]] || [[ "${SHELL:-}" == */zsh ]]; then
        shell_rc="${HOME}/.zshrc"
    elif [[ -f "${HOME}/.bashrc" ]] || [[ "${SHELL:-}" == */bash ]]; then
        shell_rc="${HOME}/.bashrc"
    elif [[ -f "${HOME}/.profile" ]]; then
        shell_rc="${HOME}/.profile"
    fi

    if [[ -n "$shell_rc" ]] && ! grep -q '# vibe-local-bin-path' "$shell_rc" 2>/dev/null; then
        {
            printf '\n# vibe-local-bin-path\n'
            printf 'export PATH="$HOME/.local/bin:$PATH"\n'
        } >> "$shell_rc" 2>/dev/null || true
    fi
}

_zig_version_gte() {
    local current="$1"
    local required="$2"
    # Strip any dev/pre-release suffix (e.g. 0.15.2-dev.1 -> 0.15.2)
    current="${current%%-*}"
    required="${required%%-*}"
    local IFS='.'
    local -a cur_parts req_parts
    read -ra cur_parts <<< "$current"
    read -ra req_parts <<< "$required"
    local i c r
    for i in 0 1 2; do
        c="${cur_parts[$i]:-0}"
        r="${req_parts[$i]:-0}"
        [[ "$c" =~ ^[0-9]+$ ]] || return 1
        [[ "$r" =~ ^[0-9]+$ ]] || return 1
        if (( c > r )); then return 0; fi
        if (( c < r )); then return 1; fi
    done
    return 0
}

install_zig() {
    step "Zig Toolchain"

    _ensure_local_bin_on_path

    if command -v zig &>/dev/null; then
        local current_zig_ver
        current_zig_ver="$(zig version 2>/dev/null || echo "0.0.0")"
        if _zig_version_gte "$current_zig_ver" "$ZIG_VERSION"; then
            success "Zig ${current_zig_ver} already installed at $(command -v zig)"
            return 0
        fi
        info "Found Zig ${current_zig_ver} — upgrading to ${ZIG_VERSION}..."
    else
        info "Zig not found — installing Zig ${ZIG_VERSION}..."
    fi

    local os_raw arch_raw zig_os zig_arch
    os_raw="$(uname -s)"
    arch_raw="$(uname -m)"

    case "$os_raw" in
        Linux)  zig_os="linux" ;;
        Darwin) zig_os="macos" ;;
        *)
            warn "Unsupported OS '${os_raw}' for automatic Zig install — skipping"
            return 0
            ;;
    esac

    case "$arch_raw" in
        x86_64|amd64)  zig_arch="x86_64" ;;
        aarch64|arm64) zig_arch="aarch64" ;;
        *)
            warn "Unsupported architecture '${arch_raw}' for automatic Zig install — skipping"
            return 0
            ;;
    esac

    local install_base="${HOME}/.local/share/zig"
    local install_dir="${install_base}/zig-${zig_arch}-${zig_os}-${ZIG_VERSION}"
    local local_bin="${HOME}/.local/bin"

    if [[ -x "${install_dir}/zig" ]]; then
        ln -sf "${install_dir}/zig" "${local_bin}/zig"
        hash -r 2>/dev/null || true
        success "Linked existing Zig ${ZIG_VERSION} to ${local_bin}/zig"
        return 0
    fi

    local tarball="zig-${zig_arch}-${zig_os}-${ZIG_VERSION}.tar.xz"
    local url="https://ziglang.org/download/${ZIG_VERSION}/${tarball}"
    local zig_tmp
    zig_tmp="$(mktemp -d)"

    info "Downloading Zig ${ZIG_VERSION} (${zig_arch}-${zig_os})..."
    if ! run_with_spinner "Downloading ${tarball}" curl -fsSL "$url" -o "${zig_tmp}/${tarball}"; then
        warn "Failed to download Zig ${ZIG_VERSION} from ${url} — skipping"
        rm -rf "${zig_tmp}"
        return 0
    fi

    # Verify SHA-256 against official ziglang.org/download/index.json
    local sha_cmd=""
    if command -v sha256sum &>/dev/null; then
        sha_cmd="sha256sum"
    elif command -v shasum &>/dev/null; then
        sha_cmd="shasum -a 256"
    fi

    if [[ -n "$sha_cmd" ]] && command -v python3 &>/dev/null; then
        local expected_sha
        expected_sha="$(curl -fsSL https://ziglang.org/download/index.json 2>/dev/null | ZIG_VER="$ZIG_VERSION" ZIG_TARGET="${zig_arch}-${zig_os}" python3 -c "
import json, os, sys
try:
    idx = json.load(sys.stdin)
    print(idx[os.environ['ZIG_VER']][os.environ['ZIG_TARGET']]['shasum'])
except Exception:
    pass
" || true)"
        if [[ -n "$expected_sha" ]]; then
            local actual_sha
            actual_sha="$($sha_cmd "${zig_tmp}/${tarball}" | awk '{print $1}')"
            if [[ "$actual_sha" != "$expected_sha" ]]; then
                error "Zig ${ZIG_VERSION} SHA-256 mismatch (expected ${expected_sha}, got ${actual_sha})"
                rm -rf "${zig_tmp}"
                return 1
            fi
            success "Verified Zig ${ZIG_VERSION} SHA-256 checksum"
        else
            warn "Could not fetch Zig checksum index — skipping SHA-256 verification"
        fi
    fi

    mkdir -p "${install_dir}" "${local_bin}"
    if ! run_with_spinner "Extracting Zig ${ZIG_VERSION}" tar -xf "${zig_tmp}/${tarball}" -C "${install_dir}" --strip-components=1; then
        error "Failed to extract Zig ${ZIG_VERSION}"
        rm -rf "${zig_tmp}" "${install_dir}"
        return 1
    fi
    rm -rf "${zig_tmp}"

    ln -sf "${install_dir}/zig" "${local_bin}/zig"
    hash -r 2>/dev/null || true

    if command -v zig &>/dev/null; then
        success "Zig $(zig version) installed to ${local_bin}/zig"
    else
        warn "Zig extracted to ${install_dir}/zig, but 'zig' is not yet on PATH"
    fi
}

# ─── Phase 5: Project Dependencies ──────────────────────────────────────────

install_project_deps() {
    step "Project Dependencies"

    cd "$SCRIPT_DIR"

    if [[ ! -f package.json ]]; then
        error "package.json not found in $SCRIPT_DIR"
        exit 1
    fi

    info "Running npm install (compiles native modules — typically 1-3 minutes)..."
    if run_with_output "npm install" npm install; then
        success "npm install completed"
    else
        warn "npm install had issues — attempting electron-rebuild..."
        rebuild_native_modules
    fi

    if [[ ! -d node_modules ]] || [[ ! -d node_modules/electron ]]; then
        error "node_modules is missing or incomplete — check ${LOG_FILE}"
        exit 1
    fi

    success "Project dependencies installed"
}

install_vibe_mux() {
    step "Vibe-Mux Native TUI"

    local MUX_RELEASE_BIN="${SCRIPT_DIR}/src/mux/target/release/vibe-mux"
    if [ -x "${MUX_RELEASE_BIN}" ] && command -v vibe-mux &>/dev/null; then
        success "vibe-mux is already built (${MUX_RELEASE_BIN}) and installed at $(command -v vibe-mux)"
        return
    fi

    info "Compiling vibe-mux (pure-Rust Agent Multiplexer TUI)..."
    if ! command -v cargo &>/dev/null; then
        warn "Cargo not found, skipping vibe-mux compilation. Please install Rust."
        return
    fi

    # Build in-tree release binary so electron-builder extraResources and dev runs find src/mux/target/release/vibe-mux
    if run_with_output "cargo build --release --manifest-path src/mux/Cargo.toml --locked" \
        cargo build --release --manifest-path "${SCRIPT_DIR}/src/mux/Cargo.toml" --locked; then
        local LOCAL_BIN="${HOME}/.local/bin"
        mkdir -p "${LOCAL_BIN}"
        install -m 755 "${MUX_RELEASE_BIN}" "${LOCAL_BIN}/vibe-mux"
        success "vibe-mux built (${MUX_RELEASE_BIN}) and installed to ${LOCAL_BIN}/vibe-mux"
        if ! command -v vibe-mux &>/dev/null; then
            export PATH="${LOCAL_BIN}:${PATH}"
            info "Added ~/.local/bin to PATH for vibe-mux"
        fi
    else
        warn "vibe-mux compilation failed. Check ${LOG_FILE}"
    fi
}

rebuild_native_modules() {
    info "Rebuilding native modules for Electron..."
    cd "$SCRIPT_DIR"

    if ! npx --no -- electron-rebuild --version &>/dev/null 2>&1; then
        run_with_spinner "Installing @electron/rebuild" \
            npm install --save-dev @electron/rebuild
    fi

    if run_with_spinner "Rebuilding node-pty for Electron" \
        npx electron-rebuild -f -w node-pty; then
        success "node-pty rebuilt"
    else
        error "node-pty rebuild failed — check ${LOG_FILE}"
        exit 1
    fi

    if run_with_spinner "Rebuilding better-sqlite3 for Electron" \
        npx electron-rebuild -f -w better-sqlite3; then
        success "better-sqlite3 rebuilt"
    else
        error "better-sqlite3 rebuild failed — check ${LOG_FILE}"
        exit 1
    fi
}

# ─── Phase 4: Build ─────────────────────────────────────────────────────────

build_project() {
    step "Build"

    cd "$SCRIPT_DIR"

    if run_with_spinner "Building renderer (Vite)" npm run build:renderer; then
        success "Renderer built → dist/renderer/"
    else
        error "Renderer build failed — check ${LOG_FILE}"
        [[ -r "$LOG_FILE" ]] && tail -n 20 "$LOG_FILE" >&2 || true
        exit 1
    fi

    if run_with_spinner "Building main process (TypeScript)" npm run build:main; then
        success "Main process built → dist/main/"
    else
        error "Main process build failed — check ${LOG_FILE}"
        [[ -r "$LOG_FILE" ]] && tail -n 20 "$LOG_FILE" >&2 || true
        exit 1
    fi

    if run_with_spinner "Building CLI (TypeScript)" npm run build:cli; then
        success "CLI built → dist/cli/"
    else
        warn "CLI build failed — check ${LOG_FILE}"
    fi

    if run_with_spinner "Building agent tool runner" npm run build:runner; then
        success "Tool runner built → dist/tool-runner/"
    else
        warn "Tool runner build failed — agent tools will run as your user (check ${LOG_FILE})"
    fi

    if [[ -f dist/main/index.js ]] && [[ -f dist/renderer/index.html ]]; then
        success "Build output verified"
    else
        error "Build output is incomplete"
        exit 1
    fi
}

# ─── Phase 4.5: Agent service account ───────────────────────────────────────
# Default (Option B — zero root): agent OS/git/RE/media commands run under your
# own UID inside Bubblewrap (`bwrap`) workspace isolation wrapped in
# `systemd-run --user --scope --slice=vibe-agent.slice` with JSONL audit logs.
# Opt into the legacy separate `vibe-agent` system account via --service-account.

setup_tool_runner() {
    step "Agent sandbox & isolation"

    local has_bwrap="false"
    if command -v bwrap &>/dev/null; then
        if bwrap --unshare-pid --unshare-net --die-with-parent --new-session \
            --proc /proc --dev /dev --tmpfs /tmp \
            --ro-bind /usr /usr --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 \
            --ro-bind-try /bin /bin --ro-bind-try /sbin /sbin \
            -- /bin/true &>/dev/null; then
            has_bwrap="true"
            success "Bubblewrap (bwrap) verified — zero-root namespace isolation active by default"
            substep "Agent commands run under your UID with native workspace permissions, systemd user slice (vibe-agent.slice), and ~/.vibe/logs/agent-exec-audit.jsonl"
        else
            warn "Bubblewrap (bwrap) is installed but failed to create namespaces (check AppArmor / unprivileged userns policy)"
            substep "Without working bwrap, Podman/Docker, or vibe-agent, agent commands will run unsandboxed as your user"
        fi
    else
        warn "Bubblewrap (bwrap) is NOT installed — without bwrap, Podman/Docker, or vibe-agent, agent commands will run unsandboxed as your user"
        substep "Install 'bubblewrap' for zero-root workspace isolation, or re-run with --service-account"
    fi

    local has_local_sandbox="$has_bwrap"
    local local_sandbox_name=""
    if [[ "$has_bwrap" == "true" ]]; then
        local_sandbox_name="bwrap"
    elif command -v podman &>/dev/null && podman info &>/dev/null; then
        has_local_sandbox="true"
        local_sandbox_name="podman"
    elif command -v docker &>/dev/null && docker info &>/dev/null; then
        has_local_sandbox="true"
        local_sandbox_name="docker"
    fi

    if [[ "${SERVICE_ACCOUNT_WANTED:-}" == "false" ]]; then
        if [[ "$has_local_sandbox" == "true" ]]; then
            info "Using local sandbox (${local_sandbox_name}); skipped legacy vibe-agent service account (--no-service-account)"
        else
            warn "Skipped vibe-agent service account (--no-service-account) and no local sandbox detected — commands will run unsandboxed as your user"
        fi
        return 0
    fi

    if [[ "${SERVICE_ACCOUNT_WANTED:-}" != "true" ]]; then
        if [[ "$MODE" == "interactive" ]]; then
            local default_yn="n"
            local prompt_text="Also set up the optional separate 'vibe-agent' system account (requires sudo & vibe-agent-grant ACLs)?"
            if [[ "$has_local_sandbox" != "true" ]]; then
                default_yn="y"
                prompt_text="No usable local sandbox (bwrap/podman/docker) detected. Set up the separate 'vibe-agent' system account for OS isolation (requires sudo)?"
            fi
            local answer
            answer="$(ask_yn "$prompt_text" "$default_yn")"
            if [[ "$answer" != "y" && "$answer" != "yes" ]]; then
                if [[ "$has_local_sandbox" == "true" ]]; then
                    info "Using local sandbox (${local_sandbox_name}) (pass --service-account to opt into vibe-agent)"
                else
                    warn "Proceeding without bwrap, container runtime, or vibe-agent — commands will run unsandboxed under your user UID"
                fi
                return 0
            fi
        else
            if [[ "$has_local_sandbox" == "true" ]]; then
                info "Using local sandbox (${local_sandbox_name}) (pass --service-account to opt into the legacy vibe-agent account)"
                return 0
            fi
            warn "No usable local sandbox (bwrap/podman/docker) detected — attempting 'vibe-agent' service account setup to preserve OS isolation (pass --no-service-account to skip)"
        fi
    fi
    if [[ "$(uname -s)" != "Linux" ]] || ! command -v systemctl &>/dev/null; then
        warn "The agent service account needs Linux with systemd — skipping (tools run as your user)"
        return 0
    fi

    cd "$SCRIPT_DIR"
    local runner="dist/tool-runner/vibe-tool-runner.js"
    if [[ ! -f "$runner" ]]; then
        warn "Tool runner not built (${runner}) — skipping; run: npm run build:runner && make install-service"
        return 0
    fi
    if ! command -v setfacl &>/dev/null; then
        pkg_install acl || warn "Could not install 'acl' (setfacl) — vibe-agent-grant needs it"
    fi

    local me="${SUDO_USER:-$USER}"
    info "Creating the vibe-agent system account and the vibe-tool-runner service (needs sudo)"
    if _sudo bash "$SCRIPT_DIR/scripts/setup-tool-runner.sh" --runner "$SCRIPT_DIR/$runner" --user "$me" 2>&1 | tee -a "$LOG_FILE"; then
        success "Agent tools will run as 'vibe-agent'"
        substep "Share a project folder with the agent:  vibe-agent-grant /path/to/project"
        substep "Log out and back in once so your account's new 'vibe' group membership applies"
    else
        warn "Service account setup failed — check ${LOG_FILE}; retry with: make install-service"
    fi
}

# ─── Phase 5: Package ───────────────────────────────────────────────────────

package_project() {
    step "Package"

    cd "$SCRIPT_DIR"

    info "Creating distributable packages (AppImage + .deb)..."
    info "This runs electron-builder — may take 1-2 minutes..."

    # Clean stale artifacts from previous builds so only the current version is output
    # (electron-builder does not clear its output dir, which would otherwise leave
    # old-version AppImages/.debs alongside the new ones).
    rm -rf "${SCRIPT_DIR}/release"

    # On Arch, build pacman + AppImage; on Debian/Kali, build deb + AppImage
    local eb_args=""
    if [[ "$PKG_MGR" == "pacman" ]]; then
        eb_args="--linux pacman AppImage"
    fi
    if run_with_spinner "Packaging with electron-builder" npx electron-builder $eb_args; then
        success "Packaging complete"
    else
        warn "Packaging failed — check ${LOG_FILE}"
        warn "You can retry manually: npm run package"
        return 1
    fi

    # Show what was created
    if [[ -d release ]]; then
        success "Distributable packages created in release/:"
        local found_any=false
        shopt -s nullglob
        for f in release/*.AppImage release/*.deb release/*.pacman release/*.rpm release/*.snap; do
            if [[ -f "$f" ]]; then
                local size
                size="$(du -h "$f" | cut -f1)"
                substep "$(basename "$f") (${size})"
                found_any=true
            fi
        done
        shopt -u nullglob
        if [[ "$found_any" == false ]]; then
            substep "(check release/ for output files)"
        fi
    else
        warn "release/ directory not found — packaging may have failed"
        warn "Run manually: npm run package"
    fi
}

# ─── Phase 6: Ollama Setup Wizard ───────────────────────────────────────────

OLLAMA_ENDPOINT=""
OLLAMA_MODE=""  # "local" | "remote" | "skip"

setup_ollama() {
    step "Ollama Setup"

    if [[ "$MODE" != "interactive" && "$OLLAMA_WANTED" != "true" ]]; then
        info "Skipping Ollama setup (use --with-ollama to enable)"
        OLLAMA_MODE="skip"
        return 0
    fi

    info "Vibe is optimized for local AI models via Ollama."
    info "You can run Ollama on this machine, connect to a remote server,"
    info "or skip Ollama entirely and use cloud providers (Anthropic/OpenAI)."

    local choice
    choice="$(ask_choice "How do you want to connect to Ollama?" \
        "Install/use Ollama locally (this machine runs models)" \
        "Connect to a remote Ollama server (enter URL)" \
        "Skip Ollama — use cloud providers only"
    )"

    case "$choice" in
        1) OLLAMA_MODE="local";  setup_ollama_local ;;
        2) OLLAMA_MODE="remote"; setup_ollama_remote ;;
        3) OLLAMA_MODE="skip"
           warn "Skipping Ollama — configure cloud API keys in Vibe Settings"
           ;;
    esac
}

setup_ollama_local() {
    info "Setting up Ollama locally..."

    if command -v ollama &>/dev/null; then
        local ollama_version
        ollama_version="$(ollama --version 2>/dev/null || echo "unknown")"
        success "Ollama is already installed (${ollama_version})"
    else
        info "Downloading and installing Ollama..."
        if run_with_output "Ollama installer" bash -c \
            "curl -fsSL https://ollama.com/install.sh | sh"; then
            success "Ollama installed"
        else
            error "Ollama installation failed"
            warn "Install manually: curl -fsSL https://ollama.com/install.sh | sh"
            return 1
        fi
    fi

    OLLAMA_ENDPOINT="http://localhost:11434"
    start_ollama_local
    pull_ollama_models
}

start_ollama_local() {
    if curl -sf http://localhost:11434/api/tags &>/dev/null; then
        success "Ollama server is already running"
        return 0
    fi

    info "Starting Ollama server..."

    if systemctl is-active --quiet ollama 2>/dev/null; then
        success "Ollama is running via systemd"
        return 0
    fi

    if _sudo systemctl start ollama 2>/dev/null; then
        info "Waiting for Ollama to start..."
        local waited=0
        while [[ $waited -lt 15 ]]; do
            if curl -sf http://localhost:11434/api/tags &>/dev/null; then
                success "Ollama started via systemd"
                return 0
            fi
            sleep 1
            ((waited++))
        done
        warn "Ollama systemd started but not yet responding"
        return 0
    fi

    info "No systemd service — starting Ollama in background..."
    ollama serve >> "$LOG_FILE" 2>&1 &
    disown
    local waited=0
    while [[ $waited -lt 10 ]]; do
        if curl -sf http://localhost:11434/api/tags &>/dev/null; then
            success "Ollama started in background"
            return 0
        fi
        sleep 1
        ((waited++))
    done
    warn "Could not start Ollama automatically"
    warn "Start it manually: ollama serve"
}

setup_ollama_remote() {
    info "Connecting to a remote Ollama server..."
    info "Enter the URL of the machine running Ollama."
    info "Examples: http://192.168.1.100:11434  or  http://myserver:11434"

    local url
    url="$(ask_text "Ollama server URL" "http://192.168.1.100:11434")"
    url="${url%/}"

    info "Testing connection to ${url}..."

    if curl -sf --connect-timeout 10 "${url}/api/tags" &>/dev/null; then
        success "Connected to Ollama at ${url}"
        OLLAMA_ENDPOINT="$url"

        # Show remote models
        local model_list
        model_list="$(curl -sf "${url}/api/tags" | python3 -c "
import sys, json
try:
    data = json.load(sys.stdin)
    for m in data.get('models', []):
        name = m.get('name', 'unknown')
        size = m.get('size', 0)
        gb = size / (1024**3)
        print(f'  {name} ({gb:.1f} GB)')
except:
    pass
" 2>/dev/null)" || model_list=""

        if [[ -n "$model_list" ]]; then
            info "Models available on remote server:"
            echo "$model_list"
        else
            info "No models detected (or could not parse response)"
        fi

        save_ollama_url "$url"
    else
        error "Cannot reach Ollama at ${url}"
        warn "Make sure Ollama is running on the remote machine:"
        substep "OLLAMA_HOST=0.0.0.0:11434 ollama serve"
        warn "And that the firewall allows port 11434"

        local save_anyway
        save_anyway="$(ask_yn "Save this URL anyway and configure later?" "y")"
        if [[ "$save_anyway" == "y" ]]; then
            OLLAMA_ENDPOINT="$url"
            save_ollama_url "$url"
            warn "URL saved — connect to Ollama later via Vibe Settings"
        else
            OLLAMA_MODE="skip"
            warn "Skipping Ollama remote setup"
        fi
    fi
}

save_ollama_url() {
    local url="$1"
    local config_file="$HOME/.vibe_config.json"

    (
        umask 077
        VIBE_CFG_FILE="$config_file" VIBE_OLLAMA_URL="$url" python3 -c '
import json, os, sys
cfg_file = os.environ["VIBE_CFG_FILE"]
url = os.environ["VIBE_OLLAMA_URL"]
try:
    cfg = {}
    if os.path.isfile(cfg_file):
        with open(cfg_file, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    cfg["ollamaUrl"] = url
    with open(cfg_file, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2)
    os.chmod(cfg_file, 0o600)
except Exception as e:
    print(f"fail: {e}", file=sys.stderr)
    sys.exit(1)
'
    ) 2>/dev/null && success "Ollama URL saved to ${config_file}" \
                  || warn "Could not update config — set URL in Vibe Settings"
}

# ─── Baseline Configuration ─────────────────────────────────────────────────

write_baseline_config() {
    local config_file="$HOME/.vibe_config.json"
    info "Writing baseline configuration..."

    local default_provider ollama_url
    case "${OLLAMA_MODE:-skip}" in
        local)  default_provider="ollama"; ollama_url="http://localhost:11434" ;;
        remote) default_provider="ollama"; ollama_url="${OLLAMA_ENDPOINT:-http://localhost:11434}" ;;
        *)      default_provider="anthropic"; ollama_url="http://localhost:11434" ;;
    esac

    (
        umask 077
        VIBE_CFG_FILE="$config_file" \
        VIBE_OLLAMA_URL="$ollama_url" \
        VIBE_DEFAULT_PROVIDER="$default_provider" \
        python3 -c '
import json, os, sys
config_file = os.path.expanduser(os.environ["VIBE_CFG_FILE"])
defaults = {
    "ollamaUrl": os.environ["VIBE_OLLAMA_URL"],
    "defaultProvider": os.environ["VIBE_DEFAULT_PROVIDER"],
    "defaultAgent": "sisyphus",
    "theme": "catppuccin-mocha",
}
try:
    cfg = {}
    if os.path.isfile(config_file):
        with open(config_file, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    for key, val in defaults.items():
        cfg.setdefault(key, val)
    with open(config_file, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2)
    os.chmod(config_file, 0o600)
except Exception as e:
    print(f"Config write failed: {e}", file=sys.stderr)
    sys.exit(1)
'
    ) 2>/dev/null && success "Baseline config: defaultProvider=${default_provider}, defaultAgent=sisyphus" \
                  || warn "Could not write baseline config — configure in Vibe Settings"
}

# ─── Model Pulling ──────────────────────────────────────────────────────────

pull_ollama_models() {
    if [[ "$OLLAMA_MODE" != "local" ]]; then
        return 0
    fi

    local endpoint="${OLLAMA_ENDPOINT:-http://localhost:11434}"

    if ! curl -sf "${endpoint}/api/tags" &>/dev/null; then
        warn "Ollama server not reachable — skipping model pull"
        warn "Pull models manually: ollama pull <model>"
        return 0
    fi

    # Get installed models
    local installed_models
    installed_models="$(curl -sf "${endpoint}/api/tags" | python3 -c "
import sys, json
try:
    for m in json.load(sys.stdin).get('models', []):
        print(m.get('name', '').split(':')[0])
except:
    pass
" 2>/dev/null)" || installed_models=""

    info "Currently installed models:"
    if [[ -n "$installed_models" ]]; then
        echo "$installed_models" | while read -r m; do substep "$m"; done
    else
        substep "(none)"
    fi

    printf "\n"
    info "Recommended models for Vibe:"
    substep "1. qwen3-coder      — Primary coding model"
    substep "2. devstral          — Mistral coding model"
    substep "3. nomic-embed-text  — Embeddings for semantic search (~274MB)"
    printf "\n"
    info "Optional models:"
    substep "4. qwen3.5           — General purpose"
    substep "5. magistral         — Mistral reasoning"
    substep "6. llama-scout       — Meta efficiency model"

    if [[ "$MODE" == "auto" ]]; then
        local all_models=("${OLLAMA_MODELS_RECOMMENDED[@]}" "${OLLAMA_MODELS_OPTIONAL[@]}")
        for model in "${all_models[@]}"; do
            pull_single_model "$model" "$installed_models"
        done
        return 0
    fi

    if [[ "$MODE" == "minimal" ]]; then
        return 0
    fi

    local choices
    choices="$(ask_select "Which models to pull?" \
        "qwen3-coder (recommended)" \
        "devstral (recommended)" \
        "nomic-embed-text (recommended)" \
        "qwen3.5 (optional)" \
        "magistral (optional)" \
        "llama-scout (optional)"
    )"

    local model_map=(
        "qwen3-coder" "devstral" "nomic-embed-text"
        "qwen3.5" "magistral" "llama-scout"
    )

    if [[ "$choices" == "s" ]]; then
        info "Skipping model pull"
        return 0
    fi

    local selected_models=()
    if [[ "$choices" == "a" || "$choices" == "all" ]]; then
        selected_models=("${model_map[@]}")
    else
        for num in $choices; do
            if [[ "$num" =~ ^[0-9]+$ ]] && [[ $num -ge 1 ]] && [[ $num -le ${#model_map[@]} ]]; then
                selected_models+=("${model_map[$((num-1))]}")
            fi
        done
    fi

    for model in "${selected_models[@]}"; do
        pull_single_model "$model" "$installed_models"
    done
}

pull_single_model() {
    local model="$1"
    local installed="$2"

    if echo "$installed" | grep -q "^${model}$"; then
        substep "${model} — already installed"
        return 0
    fi

    info "Pulling ${model} (this downloads the model — may take a while)..."
    # ollama pull has its own progress bar — let it show directly
    if ollama pull "$model" 2>&1 | tee -a "$LOG_FILE"; then
        success "${model} pulled"
    else
        warn "Failed to pull ${model} — try: ollama pull ${model}"
    fi
}

# ─── Phase 7: Ollama Performance Tuning ─────────────────────────────────────

configure_ollama_performance() {
    step "Ollama Performance Tuning"

    if [[ "$OLLAMA_MODE" == "skip" ]]; then
        info "Ollama not configured — skipping"
        return 0
    fi

    if [[ "$OLLAMA_MODE" == "remote" ]]; then
        info "Using remote Ollama — performance settings apply on the server."
        info "Recommended server-side environment variables:"
        substep "OLLAMA_NUM_PARALLEL=2       (concurrent request slots)"
        substep "OLLAMA_KV_CACHE_TYPE=q8_0   (halves KV cache VRAM)"
        substep "OLLAMA_FLASH_ATTENTION=1    (faster attention)"
        substep "OLLAMA_HOST=0.0.0.0:11434  (accept remote connections)"
        return 0
    fi

    if ! command -v ollama &>/dev/null; then
        info "Ollama not installed — skipping"
        return 0
    fi

    info "These environment variables optimize Ollama model inference."

    local answer
    answer="$(ask_yn "Apply recommended Ollama performance settings?" "y")"
    if [[ "$answer" != "y" ]]; then
        return 0
    fi

    local env_vars=(
        "OLLAMA_NUM_PARALLEL=2"
        "OLLAMA_KV_CACHE_TYPE=q8_0"
        "OLLAMA_FLASH_ATTENTION=1"
        "OLLAMA_HOST=127.0.0.1:11434"
    )

    if systemctl list-unit-files ollama.service &>/dev/null 2>&1; then
        info "Detected Ollama systemd service — creating override..."
        _sudo mkdir -p /etc/systemd/system/ollama.service.d

        local override_content="[Service]"
        for var in "${env_vars[@]}"; do
            override_content+=$'\n'"Environment=\"${var}\""
        done
        override_content+=$'\n'

        echo "$override_content" | _sudo tee /etc/systemd/system/ollama.service.d/override.conf > /dev/null
        _sudo systemctl daemon-reload

        info "Restarting Ollama with new settings..."
        if _sudo systemctl restart ollama 2>/dev/null; then
            sleep 2
            success "Ollama restarted with performance settings"
        else
            warn "Could not restart — run: sudo systemctl restart ollama"
        fi
    else
        local profile_file=""
        if [[ -f "$HOME/.zshrc" ]]; then
            profile_file="$HOME/.zshrc"
        elif [[ -f "$HOME/.bashrc" ]]; then
            profile_file="$HOME/.bashrc"
        else
            profile_file="$HOME/.bashrc"
        fi

        local marker="# Vibe Ollama settings"
        if grep -q "$marker" "$profile_file" 2>/dev/null; then
            info "Ollama settings already in ${profile_file}"
        else
            {
                printf "\n%s\n" "$marker"
                for var in "${env_vars[@]}"; do
                    printf "export %s\n" "$var"
                done
            } >> "$profile_file"
            success "Ollama settings added to ${profile_file}"
            warn "Run 'source ${profile_file}' or restart your terminal"
        fi
    fi

    info "Applied settings:"
    for var in "${env_vars[@]}"; do
        substep "$var"
    done
}

# ─── Phase 12: Media Studio (ComfyUI + FFmpeg) ──────────────────────────────

COMFYUI_WANTED=""
COMFYUI_DEFAULT_DIR="${HOME}/.local/share/vibe/ComfyUI"
COMFYUI_INSTALL_DIR=""
COMFYUI_PYTHON_BIN=""
COMFYUI_AUTO_START_LOCAL="true"
COMFYUI_BASE_URL="http://127.0.0.1:8188"
COMFYUI_IS_LOOPBACK="true"
COMFYUI_PORT="8188"
COMFYUI_STATUS="skipped"
COMFYUI_SERVICE_INSTALLED=false
COMFYUI_SERVICE_FILE=""

get_comfyui_service_file() {
    local xdg_cfg="${XDG_CONFIG_HOME:-$HOME/.config}"
    printf '%s/systemd/user/vibe-comfyui.service\n' "${xdg_cfg%/}"
}

# Returns 0 if ~/.vibe/media-config.json explicitly cleared localComfyDir ("").
is_comfyui_explicitly_cleared() {
    local media_cfg="$HOME/.vibe/media-config.json"
    [[ -f "$media_cfg" ]] || return 1
    VIBE_MEDIA_CFG="$media_cfg" python3 -c '
import json, os, sys
try:
    with open(os.environ["VIBE_MEDIA_CFG"], "r", encoding="utf-8") as f:
        data = json.load(f)
    if isinstance(data, dict) and isinstance(data.get("localComfyDir"), str) and data["localComfyDir"].strip() == "":
        sys.exit(0)
except Exception:
    pass
sys.exit(1)
' 2>/dev/null
}

# Verify that a ComfyUI directory (and optional interpreter) has safe ownership and
# permissions along BOTH original path components AND resolved symlink referents
# before executing any code or pip commands inside it.
# - Rejects group-write and world-write bits (`S_IWGRP | S_IWOTH`) for both root
#   and non-root execution, including on root-owned system trees.
# - Under root (euid == 0): every component of the original path, resolved targets,
#   entry files (main.py, requirements.txt), and the venv package/startup paths
#   (pyvenv.cfg, site-packages, .pth/sitecustomize/usercustomize) MUST be owned by
#   uid 0 and not group/world-writable.
# - Under non-root: preserves ordinary venv symlinks (e.g. venv/bin/python -> /usr/bin/python3)
#   when both the symlink/parent components and destination have trusted ownership
#   (`euid` or `0` for read-only system trees/interpreters) without group/world write.
verify_comfyui_tree_security() {
    local target_dir="$1"
    local py_bin="${2:-}"
    local access_mode="${3:-write}"

    VIBE_CHECK_DIR="$target_dir" \
    VIBE_CHECK_PY="$py_bin" \
    VIBE_CHECK_MODE="$access_mode" \
    python3 -I -c '
import glob, os, stat, sys

euid = os.geteuid()
raw_target_dir = os.path.abspath(os.path.expanduser(os.environ["VIBE_CHECK_DIR"]))
raw_py_bin = os.environ.get("VIBE_CHECK_PY", "").strip()
mode_req = os.environ.get("VIBE_CHECK_MODE", "write")
allow_root_tree = (mode_req == "readonly")

def check_stat(st: os.stat_result, allow_root_owner: bool = False, is_symlink: bool = False) -> bool:
    if euid == 0:
        if st.st_uid != 0:
            return False
        if not is_symlink and (stat.S_IMODE(st.st_mode) & (stat.S_IWGRP | stat.S_IWOTH)):
            return False
        return True
    allowed_uids = (euid, 0) if allow_root_owner else (euid,)
    if st.st_uid not in allowed_uids:
        return False
    if not is_symlink and (stat.S_IMODE(st.st_mode) & (stat.S_IWGRP | stat.S_IWOTH)):
        return False
    return True

def check_original_and_resolved(raw_path: str, allow_root_owner: bool = False, require_file: bool = False, require_dir: bool = False) -> bool:
    if not os.path.isabs(raw_path):
        return False
    # 1. Walk every prefix component of the ORIGINAL path (lstat) so an untrusted
    #    user cannot control or swap an intermediate symlink/parent component.
    parts = os.path.normpath(raw_path).split(os.sep)
    cur = os.sep
    for i, part in enumerate(parts):
        if i == 0:
            st = os.lstat(os.sep)
            if not check_stat(st, allow_root_owner=True):
                return False
            continue
        if not part:
            continue
        cur = os.path.join(cur, part)
        st = os.lstat(cur)
        is_link = stat.S_ISLNK(st.st_mode)
        is_leaf = (i == len(parts) - 1)
        # Ancestor dirs may be root-owned (e.g. /home, /opt, /usr); leaf uses allow_root_owner.
        if not check_stat(st, allow_root_owner=(True if not is_leaf else allow_root_owner), is_symlink=is_link):
            return False

    # 2. Check the canonical resolved path and all of its ancestors as well.
    real_path = os.path.realpath(raw_path)
    if require_dir and not os.path.isdir(real_path):
        return False
    if require_file and not os.path.isfile(real_path):
        return False
    real_parts = real_path.split(os.sep)
    rcur = os.sep
    for i, part in enumerate(real_parts):
        if i == 0:
            st = os.lstat(os.sep)
            if not check_stat(st, allow_root_owner=True):
                return False
            continue
        if not part:
            continue
        rcur = os.path.join(rcur, part)
        st = os.lstat(rcur)
        is_leaf = (i == len(real_parts) - 1)
        if not check_stat(st, allow_root_owner=(True if not is_leaf else allow_root_owner)):
            return False
    return True

def check_venv_runtime_trust(py_path: str) -> bool:
    # For a venv interpreter (parent dir is bin/ with sibling pyvenv.cfg), verify
    # pyvenv.cfg, lib/python*/site-packages, and startup hook files (.pth,
    # sitecustomize.py, usercustomize.py) have trusted ownership and no group/world write.
    bin_dir = os.path.dirname(os.path.normpath(py_path))
    venv_root = os.path.dirname(bin_dir)
    pyvenv_cfg = os.path.join(venv_root, "pyvenv.cfg")
    if not os.path.isfile(pyvenv_cfg):
        return True
    if not check_original_and_resolved(venv_root, allow_root_owner=True, require_dir=True):
        return False
    if not check_original_and_resolved(pyvenv_cfg, allow_root_owner=True, require_file=True):
        return False
    for sp in glob.glob(os.path.join(venv_root, "lib", "python*", "site-packages")) + \
              glob.glob(os.path.join(venv_root, "lib64", "python*", "site-packages")):
        if not check_original_and_resolved(sp, allow_root_owner=True, require_dir=True):
            return False
        for hook_name in ("sitecustomize.py", "usercustomize.py"):
            hp = os.path.join(sp, hook_name)
            if os.path.lexists(hp):
                if not check_original_and_resolved(hp, allow_root_owner=True, require_file=True):
                    return False
        for pth in glob.glob(os.path.join(sp, "*.pth")):
            if not check_original_and_resolved(pth, allow_root_owner=True, require_file=True):
                return False
    return True

try:
    if not check_original_and_resolved(raw_target_dir, allow_root_owner=allow_root_tree, require_dir=True):
        sys.exit(1)

    main_py = os.path.join(raw_target_dir, "main.py")
    if os.path.lexists(main_py):
        if not check_original_and_resolved(main_py, allow_root_owner=allow_root_tree, require_file=True):
            sys.exit(1)

    req_txt = os.path.join(raw_target_dir, "requirements.txt")
    if os.path.lexists(req_txt):
        if not check_original_and_resolved(req_txt, allow_root_owner=allow_root_tree, require_file=True):
            sys.exit(1)

    if raw_py_bin:
        if not os.path.isabs(raw_py_bin):
            sys.exit(1)
        if not check_original_and_resolved(raw_py_bin, allow_root_owner=True, require_file=True):
            sys.exit(1)
        if not check_venv_runtime_trust(raw_py_bin):
            sys.exit(1)
except Exception:
    sys.exit(1)
sys.exit(0)
' 2>/dev/null
}

# Read a validated absolute interpreter path from ~/.vibe/media-config.json when it
# is configured for the exact directory `expected_dir`.
read_configured_comfyui_python() {
    local expected_dir="$1"
    local media_cfg="$HOME/.vibe/media-config.json"
    [[ -f "$media_cfg" ]] || return 1

    VIBE_MEDIA_CFG="$media_cfg" \
    VIBE_EXPECTED_DIR="$expected_dir" \
    python3 -I -c '
import json, os, sys
try:
    with open(os.environ["VIBE_MEDIA_CFG"], "r", encoding="utf-8") as f:
        cfg = json.load(f)
    if not isinstance(cfg, dict):
        sys.exit(1)
    cfg_dir = (cfg.get("localComfyDir") or "").strip()
    cfg_py = (cfg.get("localPythonPath") or "").strip()
    if not cfg_dir or not cfg_py:
        sys.exit(1)
    if os.path.realpath(os.path.expanduser(cfg_dir)) != os.path.realpath(os.path.expanduser(os.environ["VIBE_EXPECTED_DIR"])):
        sys.exit(1)
    exp_py = os.path.expanduser(cfg_py)
    if os.path.isabs(exp_py) and os.path.isfile(exp_py) and os.access(exp_py, os.X_OK):
        print(exp_py)
        sys.exit(0)
except Exception:
    pass
sys.exit(1)
' 2>/dev/null
}

# Verify that a Python interpreter satisfies core ComfyUI runtime imports AND
# every applicable package listed in requirements.txt (when present).
verify_comfyui_requirements_installed() {
    local py_bin="$1"
    local req_file="${2:-}"
    [[ -n "$py_bin" && -x "$py_bin" ]] || return 1

    VIBE_REQ_FILE="$req_file" "$py_bin" -I -c '
import importlib.metadata, os, re, sys

# 1. Core runtime imports must succeed
import torch, aiohttp, safetensors, PIL  # noqa: F401

req_file = os.environ.get("VIBE_REQ_FILE", "").strip()
if not req_file or not os.path.isfile(req_file):
    sys.exit(0)

try:
    from packaging.markers import Marker
except Exception:
    Marker = None

def marker_applies(marker_str: str) -> bool:
    m = marker_str.strip()
    if not m:
        return True
    if Marker is not None:
        try:
            return bool(Marker(m).evaluate())
        except Exception:
            return True
    # Conservative fallback if packaging is absent: skip obvious non-Linux markers
    if sys.platform.startswith("linux"):
        if re.search(r"sys_platform\s*==\s*[\x27\"](win32|darwin|cygwin)[\x27\"]", m):
            return False
        if re.search(r"platform_system\s*==\s*[\x27\"](Windows|Darwin)[\x27\"]", m):
            return False
    return True

req_name_re = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)")

def check_req_file(path: str, seen: set[str]) -> bool:
    real = os.path.realpath(path)
    if real in seen or not os.path.isfile(real):
        return True
    seen.add(real)
    base_dir = os.path.dirname(real)
    with open(real, "r", encoding="utf-8", errors="replace") as f:
        for raw_line in f:
            line = raw_line.split("#", 1)[0].strip()
            if not line:
                continue
            if line.startswith(("-r ", "--requirement ")):
                nested = line.split(None, 1)[1].strip()
                if not check_req_file(os.path.join(base_dir, nested), seen):
                    return False
                continue
            if line.startswith(("-", "--", "git+", "http://", "https://")):
                continue
            if ";" in line:
                spec_part, marker_part = line.split(";", 1)
                if not marker_applies(marker_part):
                    continue
            else:
                spec_part = line
            m = req_name_re.match(spec_part)
            if not m:
                continue
            dist_name = m.group(1)
            try:
                importlib.metadata.distribution(dist_name)
            except importlib.metadata.PackageNotFoundError:
                return False
    return True

sys.exit(0 if check_req_file(req_file, set()) else 1)
' &>/dev/null 2>&1
}

# Compute an environment-bound stamp combining requirements.txt SHA-256 with the
# exact Python interpreter identity (realpath, sys.prefix, Python version).
compute_comfyui_requirements_stamp() {
    local py_bin="$1"
    local req_file="$2"
    [[ -n "$py_bin" && -x "$py_bin" && -f "$req_file" ]] || return 1
    local req_hash=""
    req_hash="$(sha256sum "$req_file" 2>/dev/null | awk '{print $1}' || true)"
    [[ -n "$req_hash" ]] || return 1
    local env_id=""
    env_id="$("$py_bin" -I -c 'import os, sys; print(f"{os.path.realpath(sys.executable)}|{os.path.realpath(sys.prefix)}|{sys.version_info.major}.{sys.version_info.minor}")' 2>/dev/null || true)"
    [[ -n "$env_id" ]] || return 1
    printf '%s|%s\n' "$req_hash" "$env_id"
}

# Resolve effective (localComfyDir, localPythonPath, autoStartLocal, baseUrl, isLoopback, port)
# from a media-config JSON file and verify tree security + core runtime imports (isolated mode -I).
verify_comfyui_config_file() {
    local cfg_file="$1"
    [[ -f "$cfg_file" ]] || return 1

    local resolved=""
    resolved="$(VIBE_MEDIA_CFG="$cfg_file" python3 -I -c '
import json, os, shutil, sys
from urllib.parse import urlparse
try:
    with open(os.environ["VIBE_MEDIA_CFG"], "r", encoding="utf-8") as f:
        cfg = json.load(f)
    if not isinstance(cfg, dict):
        sys.exit(1)
    d = (cfg.get("localComfyDir") or "").strip()
    if not d or not os.path.isabs(d) or not os.path.isfile(os.path.join(d, "main.py")):
        sys.exit(1)
    py = (cfg.get("localPythonPath") or "").strip()
    if not py:
        for cand in (os.path.join(d, "venv", "bin", "python"), os.path.join(d, ".venv", "bin", "python")):
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                py = cand
                break
    if not py:
        py = shutil.which("python3") or ""
    elif not os.path.isabs(py):
        py = shutil.which(py) or ""
    if not py or not os.path.isfile(py) or not os.access(py, os.X_OK):
        sys.exit(1)
    auto_start = "false" if cfg.get("autoStartLocal") is False else "true"
    base_url = (cfg.get("baseUrl") or "http://127.0.0.1:8188").strip() or "http://127.0.0.1:8188"
    is_loopback = "false"
    port = "8188"
    try:
        parsed = urlparse(base_url)
        host = (parsed.hostname or "").lower()
        if parsed.scheme in ("http", "https") and host in ("127.0.0.1", "localhost", "::1"):
            is_loopback = "true"
            if parsed.port:
                port = str(parsed.port)
            else:
                port = "443" if parsed.scheme == "https" else "80"
    except Exception:
        pass
    print(d)
    print(py)
    print(auto_start)
    print(base_url)
    print(is_loopback)
    print(port)
except Exception:
    sys.exit(1)
' 2>/dev/null || true)"
    [[ -n "$resolved" ]] || return 1

    local eff_dir eff_py eff_auto eff_base eff_loopback eff_port
    eff_dir="$(printf '%s\n' "$resolved" | sed -n '1p')"
    eff_py="$(printf '%s\n' "$resolved" | sed -n '2p')"
    eff_auto="$(printf '%s\n' "$resolved" | sed -n '3p')"
    eff_base="$(printf '%s\n' "$resolved" | sed -n '4p')"
    eff_loopback="$(printf '%s\n' "$resolved" | sed -n '5p')"
    eff_port="$(printf '%s\n' "$resolved" | sed -n '6p')"
    [[ -n "$eff_dir" && -n "$eff_py" ]] || return 1

    verify_comfyui_tree_security "$eff_dir" "$eff_py" "readonly" || return 1
    "$eff_py" -I -c "import torch, aiohttp, safetensors, PIL" &>/dev/null 2>&1 || return 1

    VERIFIED_COMFY_DIR="$eff_dir"
    VERIFIED_COMFY_PY="$eff_py"
    VERIFIED_COMFY_AUTO_START="$eff_auto"
    VERIFIED_COMFY_BASE_URL="${eff_base:-http://127.0.0.1:8188}"
    VERIFIED_COMFY_IS_LOOPBACK="${eff_loopback:-false}"
    VERIFIED_COMFY_PORT="${eff_port:-8188}"
    return 0
}

verify_effective_comfyui_handoff() {
    verify_comfyui_config_file "$HOME/.vibe/media-config.json"
}

detect_existing_comfyui_dir() {
    local ignore_cleared="${1:-false}"
    local media_cfg="$HOME/.vibe/media-config.json"
    if [[ -f "$media_cfg" ]]; then
        local configured_state=""
        configured_state="$(VIBE_MEDIA_CFG="$media_cfg" python3 -I -c '
import json, os
try:
    with open(os.environ["VIBE_MEDIA_CFG"], "r", encoding="utf-8") as f:
        data = json.load(f)
    if isinstance(data, dict) and "localComfyDir" in data:
        raw = data.get("localComfyDir")
        if isinstance(raw, str) and raw.strip() == "":
            print("__CLEARED__")
        elif isinstance(raw, str) and raw.strip():
            d = os.path.expanduser(raw.strip())
            if os.path.isabs(d) and os.path.isfile(os.path.join(d, "main.py")):
                print(d)
except Exception:
    pass
' 2>/dev/null || true)"
        if [[ "$configured_state" == "__CLEARED__" ]]; then
            if [[ "$ignore_cleared" != "true" ]]; then
                return 1
            fi
        elif [[ -n "$configured_state" ]]; then
            echo "$configured_state"
            return 0
        fi
    fi

    local candidate
    for candidate in "$COMFYUI_DEFAULT_DIR" "$HOME/ComfyUI" "/opt/ComfyUI"; do
        if [[ -f "${candidate}/main.py" ]]; then
            echo "$candidate"
            return 0
        fi
    done
    return 1
}

# Stage merged ~/.vibe/media-config.json into an exclusively created temp file
# inside a trusted config directory, validate the resulting effective directory
# + interpreter + runtime imports, and publish atomically ONLY if validation succeeds
# (leaving any previous ~/.vibe/media-config.json untouched on failure).
write_and_validate_media_studio_config() {
    local comfy_dir="$1"
    local python_bin="$2"
    local force_replace="${3:-0}"
    local media_cfg="$HOME/.vibe/media-config.json"
    local cfg_dir
    cfg_dir="$(dirname "$media_cfg")"

    if [[ ! -d "$cfg_dir" ]]; then
        if [[ $EUID -eq 0 ]]; then
            local ancestor="$cfg_dir"
            while [[ ! -e "$ancestor" && "$ancestor" != "/" ]]; do
                ancestor="$(dirname "$ancestor")"
            done
            verify_comfyui_tree_security "$ancestor" "" "write" || return 1
        fi
        ( umask 077 && mkdir -p "$cfg_dir" && chmod 700 "$cfg_dir" 2>/dev/null ) || return 1
    fi

    # Require trusted ownership & no group/world write on destination directory,
    # and refuse to follow a symlink at the target config path.
    verify_comfyui_tree_security "$cfg_dir" "" "write" || return 1
    if [[ -L "$media_cfg" ]]; then
        return 1
    fi

    local tmp_cfg=""
    tmp_cfg="$(
        umask 077
        VIBE_MEDIA_CFG="$media_cfg" \
        VIBE_CFG_DIR="$cfg_dir" \
        VIBE_COMFY_DIR="$comfy_dir" \
        VIBE_COMFY_PY="$python_bin" \
        VIBE_FORCE_REPLACE="$force_replace" \
        python3 -I -c '
import json, os, sys, tempfile
cfg_path = os.path.expanduser(os.environ["VIBE_MEDIA_CFG"])
cfg_dir = os.path.expanduser(os.environ["VIBE_CFG_DIR"])
comfy_dir = os.environ["VIBE_COMFY_DIR"]
comfy_py = os.environ["VIBE_COMFY_PY"]
force_replace = os.environ.get("VIBE_FORCE_REPLACE") == "1"
tmp_path = None
try:
    if os.path.islink(cfg_path):
        raise RuntimeError("Refusing to write through symlink media-config.json")
    cfg = {}
    if os.path.isfile(cfg_path):
        with open(cfg_path, "r", encoding="utf-8") as f:
            loaded = json.load(f)
            if isinstance(loaded, dict):
                cfg = loaded
    cfg.setdefault("baseUrl", "http://127.0.0.1:8188")
    cfg.setdefault("authScheme", "none")
    cfg.setdefault("outputDir", ".vibe/media")
    cfg.setdefault("autoFreeVram", True)
    cfg.setdefault("allowLanHttp", False)
    cfg.setdefault("autoStartLocal", True)

    raw_dir = cfg.get("localComfyDir")
    explicitly_cleared = isinstance(raw_dir, str) and raw_dir.strip() == ""
    if explicitly_cleared and not force_replace:
        cfg["localComfyDir"] = ""
    else:
        existing_dir = raw_dir.strip() if isinstance(raw_dir, str) else ""
        preserved_dir = bool(existing_dir) and os.path.isabs(existing_dir) and os.path.isfile(os.path.join(existing_dir, "main.py"))
        if preserved_dir:
            same_dir = bool(comfy_dir) and os.path.realpath(existing_dir) == os.path.realpath(comfy_dir)
            existing_py = (cfg.get("localPythonPath") or "").strip() if isinstance(cfg.get("localPythonPath"), str) else ""
            if same_dir:
                # Setup selected and validated comfy_py for this exact directory
                # (preserving a working configured interpreter or replacing a rejected one).
                if comfy_py:
                    cfg["localPythonPath"] = comfy_py
            elif comfy_py and (not existing_py or not os.path.isabs(existing_py) or not os.path.isfile(existing_py)):
                cfg["localPythonPath"] = comfy_py
        else:
            cfg["localComfyDir"] = comfy_dir
            if comfy_py:
                cfg["localPythonPath"] = comfy_py
            else:
                cfg.pop("localPythonPath", None)

    fd, tmp_path = tempfile.mkstemp(prefix=".media-config.stage.", dir=cfg_dir)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)
    except Exception:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise
    print(tmp_path)
except Exception as e:
    print(f"media-config stage failed: {e}", file=sys.stderr)
    sys.exit(1)
'
    )" || return 1

    if [[ -z "$tmp_cfg" || ! -f "$tmp_cfg" ]]; then
        return 1
    fi

    # Validate merged directory + interpreter BEFORE replacing the live config file.
    if ! verify_comfyui_config_file "$tmp_cfg"; then
        rm -f "$tmp_cfg"
        return 1
    fi

    if [[ -L "$media_cfg" ]]; then
        rm -f "$tmp_cfg"
        return 1
    fi

    if ! VIBE_TMP_CFG="$tmp_cfg" VIBE_MEDIA_CFG="$media_cfg" python3 -I -c '
import os, sys
tmp_p = os.environ["VIBE_TMP_CFG"]
dst_p = os.environ["VIBE_MEDIA_CFG"]
if os.path.islink(dst_p):
    sys.exit(1)
os.replace(tmp_p, dst_p)
os.chmod(dst_p, 0o600)
' 2>/dev/null; then
        rm -f "$tmp_cfg"
        return 1
    fi
    return 0
}

install_comfyui_user_service() {
    local comfy_dir="$1"
    local python_bin="$2"
    local comfy_port="${3:-8188}"

    COMFYUI_SERVICE_INSTALLED=false
    COMFYUI_SERVICE_FILE="$(get_comfyui_service_file)"

    if ! command -v systemctl &>/dev/null; then
        return 0
    fi

    if [[ ! "$comfy_port" =~ ^[0-9]+$ ]] || (( comfy_port < 1 || comfy_port > 65535 )); then
        comfy_port="8188"
    fi

    local service_dir
    service_dir="$(dirname "$COMFYUI_SERVICE_FILE")"
    if [[ ! -d "$service_dir" ]]; then
        if [[ $EUID -eq 0 ]]; then
            local ancestor="$service_dir"
            while [[ ! -e "$ancestor" && "$ancestor" != "/" ]]; do
                ancestor="$(dirname "$ancestor")"
            done
            if ! verify_comfyui_tree_security "$ancestor" "" "write"; then
                warn "Skipping systemd user unit creation: destination ${ancestor} is not safely owned by uid=${EUID}"
                return 0
            fi
        fi
        ( umask 022 && mkdir -p "$service_dir" ) || return 0
    fi

    if ! verify_comfyui_tree_security "$service_dir" "" "write" || [[ -L "$COMFYUI_SERVICE_FILE" ]]; then
        warn "Skipping systemd user unit creation: ${service_dir} or unit path failed ownership/symlink checks for uid=${EUID}"
        return 0
    fi

    local extra_args=""
    if ! "$python_bin" -I -c "import torch; raise SystemExit(0 if torch.cuda.is_available() else 1)" &>/dev/null 2>&1; then
        extra_args=" --cpu"
    fi

    VIBE_SVC_FILE="$COMFYUI_SERVICE_FILE" \
    VIBE_SVC_DIR="$service_dir" \
    VIBE_COMFY_DIR="$comfy_dir" \
    VIBE_COMFY_PY="$python_bin" \
    VIBE_COMFY_PORT="$comfy_port" \
    VIBE_COMFY_EXTRA="$extra_args" \
    python3 -I -c '
import os, sys, tempfile
svc_file = os.environ["VIBE_SVC_FILE"]
svc_dir = os.environ["VIBE_SVC_DIR"]
comfy_dir = os.environ["VIBE_COMFY_DIR"]
py_bin = os.environ["VIBE_COMFY_PY"]
port = os.environ.get("VIBE_COMFY_PORT", "8188")
extra = os.environ.get("VIBE_COMFY_EXTRA", "")
if os.path.islink(svc_file):
    sys.exit(1)
def esc_pct(val: str) -> str:
    return val.replace("%", "%%")
def q(val: str) -> str:
    return "\"" + val.replace("\\", "\\\\").replace("\"", "\\\"").replace("%", "%%") + "\""
content = f"""[Unit]
Description=Vibe Local ComfyUI Media Studio Server
After=network.target

[Service]
Type=simple
WorkingDirectory={esc_pct(comfy_dir)}
ExecStart={q(py_bin)} {q(os.path.join(comfy_dir, "main.py"))} --listen 127.0.0.1 --port {port}{extra}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
"""
fd, tmp_path = tempfile.mkstemp(prefix=".vibe-comfyui.service.", dir=svc_dir)
try:
    os.fchmod(fd, 0o644)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(content)
    if os.path.islink(svc_file):
        raise RuntimeError("Refusing to replace symlink service file")
    os.replace(tmp_path, svc_file)
except Exception:
    if os.path.exists(tmp_path):
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
    sys.exit(1)
' >> "$LOG_FILE" 2>&1 || return 0

    if [[ -f "$COMFYUI_SERVICE_FILE" ]]; then
        COMFYUI_SERVICE_INSTALLED=true
    fi

    systemctl --user daemon-reload >> "$LOG_FILE" 2>&1 || true
    info "Installed optional systemd user unit: ${COMFYUI_SERVICE_FILE} (port ${comfy_port}, disabled by default so VRAM stays free when idle)"

    if [[ "$MODE" == "interactive" ]]; then
        local enable_svc
        enable_svc="$(ask_yn "Enable vibe-comfyui.service to keep ComfyUI always running at login? (Default: No)" "n")"
        if [[ "$enable_svc" == "y" ]]; then
            if systemctl --user enable --now vibe-comfyui.service >> "$LOG_FILE" 2>&1; then
                success "Enabled and started vibe-comfyui.service on http://127.0.0.1:${comfy_port}"
            else
                warn "Could not start vibe-comfyui.service — you can start local ComfyUI from Media Studio"
            fi
        fi
    fi
}

# Pick the best available host Python interpreter for creating a fresh ComfyUI venv
# (prefers Python 3.12/3.11 when a GPU is present and default python3 is 3.14+).
select_venv_base_python() {
    local has_gpu=false
    if (command -v nvidia-smi &>/dev/null && nvidia-smi &>/dev/null 2>&1) || \
       [[ -e /dev/kfd ]] || command -v rocminfo &>/dev/null; then
        has_gpu=true
    fi

    local default_py
    default_py="$(command -v python3 || true)"
    if [[ "$has_gpu" == true && -n "$default_py" ]]; then
        local py_minor=""
        py_minor="$("$default_py" -I -c 'import sys; print(sys.version_info.minor if sys.version_info.major == 3 else 0)' 2>/dev/null || echo 0)"
        if [[ "$py_minor" -ge 14 ]]; then
            local cand
            for cand in python3.12 python3.13 python3.11; do
                if command -v "$cand" &>/dev/null; then
                    command -v "$cand"
                    return 0
                fi
            done
        fi
    fi
    echo "$default_py"
}

setup_media_studio() {
    step "Media Studio (ComfyUI & FFmpeg)"

    COMFYUI_INSTALL_DIR=""
    COMFYUI_PYTHON_BIN=""
    COMFYUI_AUTO_START_LOCAL="true"
    COMFYUI_BASE_URL="http://127.0.0.1:8188"
    COMFYUI_IS_LOOPBACK="true"
    COMFYUI_PORT="8188"
    COMFYUI_SERVICE_INSTALLED=false
    COMFYUI_SERVICE_FILE="$(get_comfyui_service_file)"

    if command -v ffmpeg &>/dev/null && command -v ffprobe &>/dev/null; then
        success "FFmpeg ready ($(ffmpeg -version 2>/dev/null | head -1))"
    else
        warn "FFmpeg not found — install ffmpeg with your system package manager for Media Studio video/image editing"
    fi

    if [[ "$COMFYUI_WANTED" == "false" ]]; then
        info "Skipping ComfyUI setup (--no-comfyui)"
        COMFYUI_STATUS="skipped"
        return 0
    fi

    # Respect an explicit empty localComfyDir ("") clear marker unless --with-comfyui was explicitly requested.
    if [[ "$COMFYUI_WANTED" != "true" ]] && is_comfyui_explicitly_cleared; then
        info "Local ComfyUI was explicitly cleared in ~/.vibe/media-config.json — skipping (pass --with-comfyui to override)"
        COMFYUI_STATUS="skipped"
        return 0
    fi

    # Detect existing ComfyUI installation first (never clobber user installs).
    # Propagate COMFYUI_WANTED so explicit --with-comfyui overrides a clear marker
    # and still discovers an existing working $HOME/ComfyUI or /opt/ComfyUI.
    local existing_dir=""
    existing_dir="$(detect_existing_comfyui_dir "$COMFYUI_WANTED" || true)"

    if [[ "$MODE" == "minimal" && "$COMFYUI_WANTED" != "true" ]]; then
        if [[ -n "$existing_dir" ]]; then
            local py_existing=""
            py_existing="$(read_configured_comfyui_python "$existing_dir" || true)"
            if [[ -z "$py_existing" ]]; then
                for cand in "${existing_dir}/venv/bin/python" "${existing_dir}/.venv/bin/python"; do
                    if [[ -x "$cand" ]]; then py_existing="$cand"; break; fi
                done
            fi
            if [[ -z "$py_existing" ]]; then
                py_existing="$(command -v python3 || true)"
            fi
            if [[ -z "$py_existing" ]] || ! verify_comfyui_tree_security "$existing_dir" "$py_existing" "readonly"; then
                warn "Skipping discovered ComfyUI at ${existing_dir} — directory or interpreter ownership/permissions are unsafe for current user (uid=${EUID})"
                COMFYUI_STATUS="skipped"
                return 0
            fi
            if write_and_validate_media_studio_config "$existing_dir" "$py_existing" 0; then
                COMFYUI_INSTALL_DIR="$VERIFIED_COMFY_DIR"
                COMFYUI_PYTHON_BIN="$VERIFIED_COMFY_PY"
                COMFYUI_AUTO_START_LOCAL="$VERIFIED_COMFY_AUTO_START"
                COMFYUI_BASE_URL="$VERIFIED_COMFY_BASE_URL"
                COMFYUI_IS_LOOPBACK="$VERIFIED_COMFY_IS_LOOPBACK"
                COMFYUI_PORT="$VERIFIED_COMFY_PORT"
                COMFYUI_STATUS="detected"
                if [[ "$COMFYUI_IS_LOOPBACK" != "true" ]]; then
                    success "Detected existing local ComfyUI at ${COMFYUI_INSTALL_DIR} (passed checks; preserving remote baseUrl=${COMFYUI_BASE_URL}) → saved to ~/.vibe/media-config.json"
                else
                    success "Detected existing ComfyUI at ${COMFYUI_INSTALL_DIR} (autoStartLocal=${COMFYUI_AUTO_START_LOCAL}, baseUrl=${COMFYUI_BASE_URL}) → saved to ~/.vibe/media-config.json"
                fi
            else
                warn "Detected ComfyUI at ${existing_dir}, but runtime prerequisites or config validation failed (existing ~/.vibe/media-config.json preserved)"
                COMFYUI_STATUS="failed"
            fi
        else
            info "Minimal mode — skipping ComfyUI installation (re-run with --with-comfyui to install)"
        fi
        return 0
    fi

    if [[ "$MODE" == "interactive" && "$COMFYUI_WANTED" != "true" && -z "$existing_dir" ]]; then
        local answer
        answer="$(ask_yn "Install local ComfyUI for Media Studio? (GPU-detected PyTorch venv; ~2.5-4 GB CUDA/ROCm or ~300 MB CPU)" "y")"
        if [[ "$answer" != "y" ]]; then
            info "Skipping local ComfyUI install (you can connect a remote server or Google Colab in Media Studio)"
            return 0
        fi
    fi

    local target_dir="${existing_dir:-$COMFYUI_DEFAULT_DIR}"
    local is_external_existing=false
    if [[ -n "$existing_dir" && "$existing_dir" != "$COMFYUI_DEFAULT_DIR" ]]; then
        is_external_existing=true
        success "Found existing ComfyUI installation at ${existing_dir}"
    fi

    # Enforce strict ownership/provenance checks before executing or cloning in a tree,
    # especially when install.sh is invoked as root (uid 0).
    if [[ -d "$target_dir" ]]; then
        local check_mode="write"
        [[ "$is_external_existing" == true ]] && check_mode="readonly"
        if ! verify_comfyui_tree_security "$target_dir" "" "$check_mode"; then
            warn "Refusing to execute ComfyUI provisioning in ${target_dir}: directory ownership/permissions are unsafe for uid=${EUID}. Run install.sh as the owning user or pass --no-comfyui."
            COMFYUI_STATUS="failed"
            return 0
        fi
    elif [[ $EUID -eq 0 ]]; then
        local ancestor="$target_dir"
        while [[ ! -e "$ancestor" && "$ancestor" != "/" ]]; do
            ancestor="$(dirname "$ancestor")"
        done
        if ! verify_comfyui_tree_security "$ancestor" "" "write"; then
            warn "Refusing to provision ComfyUI as root under non-root directory ${ancestor}. Run install.sh as the target desktop user or pass --no-comfyui."
            COMFYUI_STATUS="failed"
            return 0
        fi
    fi

    # 1. Clone ComfyUI if not already present (umask 022 ensures no group/world-write bits)
    if [[ ! -f "${target_dir}/main.py" ]]; then
        ( umask 022 && mkdir -p "$(dirname "$target_dir")" )
        info "Cloning ComfyUI to ${target_dir}..."
        if run_with_spinner "Cloning ComfyUI (shallow)" \
            bash -c 'umask 022 && git clone --depth 1 https://github.com/comfyanonymous/ComfyUI.git "$1"' _ "$target_dir"; then
            success "ComfyUI cloned to ${target_dir}"
        else
            warn "ComfyUI clone failed — check ${LOG_FILE}. Media Studio can still use remote/Colab ComfyUI."
            COMFYUI_STATUS="failed"
            return 0
        fi
    fi

    # 2. Separate read-only reuse of a working configured/external interpreter from
    #    package provisioning (which ALWAYS targets an installer-owned venv).
    local py_bin=""
    local py_is_target_venv=false
    local reuse_readonly_py=false
    local configured_py=""
    configured_py="$(read_configured_comfyui_python "$target_dir" || true)"
    if [[ -n "$configured_py" ]]; then
        if verify_comfyui_tree_security "$target_dir" "$configured_py" "readonly"; then
            if verify_comfyui_requirements_installed "$configured_py" "${target_dir}/requirements.txt"; then
                py_bin="$configured_py"
                reuse_readonly_py=true
            else
                info "Configured localPythonPath (${configured_py}) is missing required packages — will provision an isolated ComfyUI venv instead of modifying it"
            fi
        else
            warn "Configured localPythonPath (${configured_py}) failed ownership/permission checks — ignoring"
        fi
    fi

    if [[ -z "$py_bin" ]]; then
        for cand in "${target_dir}/venv/bin/python" "${target_dir}/.venv/bin/python"; do
            if [[ -x "$cand" ]]; then
                py_bin="$cand"
                py_is_target_venv=true
                break
            fi
        done
    fi

    if [[ -n "$py_bin" ]] && ! verify_comfyui_tree_security "$target_dir" "$py_bin" "$([[ "$reuse_readonly_py" == true || "$is_external_existing" == true ]] && echo readonly || echo write)"; then
        warn "Refusing to execute untrusted Python interpreter ${py_bin} under uid=${EUID}. Run install.sh as the owning user or fix permissions."
        COMFYUI_STATUS="failed"
        return 0
    fi

    if [[ "$reuse_readonly_py" == true ]] || \
       ( [[ "$is_external_existing" == true && -n "$py_bin" ]] && verify_comfyui_requirements_installed "$py_bin" "${target_dir}/requirements.txt" ); then
        success "Reusing existing ComfyUI Python environment (${py_bin})"
    else
        # Whenever setup must install packages, NEVER mutate an external/system interpreter —
        # always direct installation into an installer-owned virtual environment inside target_dir.
        if [[ "$py_is_target_venv" != true ]]; then
            py_bin=""
        fi

        # Modifying an existing tree (creating venv / running pip) requires write-ownership safety.
        if ! verify_comfyui_tree_security "$target_dir" "$py_bin" "write"; then
            warn "Refusing to modify ComfyUI environment in ${target_dir}: ownership/permissions are not safely owned by uid=${EUID}."
            COMFYUI_STATUS="failed"
            return 0
        fi

        if [[ -z "$py_bin" ]]; then
            local venv_dir="${target_dir}/venv"
            # Reject a pre-existing symlink, non-directory, or untrusted destination at ${target_dir}/venv
            # before running privileged `python -m venv`.
            if [[ -L "$venv_dir" ]]; then
                warn "Refusing to create ComfyUI venv over symlink ${venv_dir}"
                COMFYUI_STATUS="failed"
                return 0
            fi
            if [[ -e "$venv_dir" ]]; then
                if [[ ! -d "$venv_dir" ]] || ! verify_comfyui_tree_security "$venv_dir" "" "write"; then
                    warn "Refusing to create ComfyUI venv in untrusted existing path ${venv_dir}"
                    COMFYUI_STATUS="failed"
                    return 0
                fi
            fi

            local base_py
            base_py="$(select_venv_base_python)"
            if [[ -z "$base_py" ]]; then
                warn "No python3 executable found on PATH — cannot create ComfyUI venv"
                COMFYUI_STATUS="failed"
                return 0
            fi
            if ! verify_comfyui_tree_security "$target_dir" "$base_py" "readonly"; then
                warn "Refusing to run untrusted base Python interpreter ${base_py} under uid=${EUID}"
                COMFYUI_STATUS="failed"
                return 0
            fi
            info "Creating isolated Python virtual environment for ComfyUI (${base_py})..."
            if run_with_spinner "Creating ComfyUI venv" \
                bash -c 'umask 022 && "$1" -m venv "$2"' _ "$base_py" "$venv_dir"; then
                py_bin="${venv_dir}/bin/python"
                py_is_target_venv=true
                success "Created ComfyUI venv at ${venv_dir}"
            else
                warn "Failed to create ComfyUI Python venv (ensure python3-venv is installed)"
                COMFYUI_STATUS="failed"
                return 0
            fi
        fi

        # 3. Install GPU-matched & Python-version-compatible PyTorch if not already present
        if "$py_bin" -I -c "import torch" &>/dev/null 2>&1; then
            local torch_v
            torch_v="$("$py_bin" -I -c "import torch; print(torch.__version__)" 2>/dev/null || echo "installed")"
            success "PyTorch already installed in ComfyUI venv (${torch_v})"
        else
            local venv_py_ver venv_py_major venv_py_minor
            venv_py_ver="$("$py_bin" -I -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")' 2>/dev/null || echo "3.12")"
            venv_py_major="${venv_py_ver%%.*}"
            venv_py_minor="${venv_py_ver#*.}"

            local torch_index="https://download.pytorch.org/whl/cpu"
            local gpu_label="CPU fallback (no local NVIDIA/AMD GPU detected)"
            if command -v nvidia-smi &>/dev/null && nvidia-smi &>/dev/null 2>&1; then
                if [[ "$venv_py_major" == "3" && "$venv_py_minor" -le 12 ]]; then
                    torch_index="https://download.pytorch.org/whl/cu124"
                    gpu_label="NVIDIA CUDA (cu124, Python ${venv_py_ver})"
                elif [[ "$venv_py_major" == "3" && "$venv_py_minor" -eq 13 ]]; then
                    torch_index="https://download.pytorch.org/whl/cu126"
                    gpu_label="NVIDIA CUDA (cu126, Python ${venv_py_ver})"
                else
                    warn "NVIDIA GPU detected, but Python ${venv_py_ver} lacks official cu124/cu126 PyTorch wheels; falling back to CPU wheels (install python3.12 for CUDA acceleration)"
                    torch_index="https://download.pytorch.org/whl/cpu"
                    gpu_label="CPU fallback (Python ${venv_py_ver} incompatible with CUDA wheel index)"
                fi
            elif [[ -e /dev/kfd ]] || command -v rocminfo &>/dev/null; then
                if [[ "$venv_py_major" == "3" && "$venv_py_minor" -le 12 ]]; then
                    torch_index="https://download.pytorch.org/whl/rocm6.2"
                    gpu_label="AMD ROCm (rocm6.2, Python ${venv_py_ver})"
                elif [[ "$venv_py_major" == "3" && "$venv_py_minor" -eq 13 ]]; then
                    torch_index="https://download.pytorch.org/whl/rocm6.3"
                    gpu_label="AMD ROCm (rocm6.3, Python ${venv_py_ver})"
                else
                    warn "AMD ROCm GPU detected, but Python ${venv_py_ver} lacks official rocm6.2/rocm6.3 PyTorch wheels; falling back to CPU wheels (install python3.12 for ROCm acceleration)"
                    torch_index="https://download.pytorch.org/whl/cpu"
                    gpu_label="CPU fallback (Python ${venv_py_ver} incompatible with ROCm wheel index)"
                fi
            fi

            info "Detected Media Studio compute target: ${gpu_label}"
            run_with_spinner "Upgrading pip in ComfyUI venv" \
                bash -c 'umask 022 && "$1" -m pip install --upgrade pip' _ "$py_bin" || true

            info "Installing PyTorch (${gpu_label}) into ComfyUI venv (this may take a few minutes)..."
            if run_with_output "pip install torch (${gpu_label})" \
                bash -c 'umask 022 && "$1" -m pip install torch torchvision torchaudio --index-url "$2"' _ "$py_bin" "$torch_index"; then
                success "PyTorch installed (${gpu_label})"
            else
                warn "PyTorch installation failed — check ${LOG_FILE}. You can retry later or use Colab ComfyUI."
                COMFYUI_STATUS="failed"
                return 0
            fi
        fi

        # 4. Install ComfyUI requirements.txt (idempotent via environment-bound stamp + full requirement verification)
        if [[ -f "${target_dir}/requirements.txt" ]]; then
            local expected_stamp=""
            local stamp_file="${target_dir}/.vibe-requirements.sha256"
            expected_stamp="$(compute_comfyui_requirements_stamp "$py_bin" "${target_dir}/requirements.txt" || true)"
            local prev_stamp=""
            [[ -f "$stamp_file" && ! -L "$stamp_file" ]] && prev_stamp="$(cat "$stamp_file" 2>/dev/null || true)"

            if [[ -n "$expected_stamp" && "$expected_stamp" == "$prev_stamp" ]] && \
               verify_comfyui_requirements_installed "$py_bin" "${target_dir}/requirements.txt"; then
                success "ComfyUI Python dependencies already up to date"
            else
                info "Installing ComfyUI requirements..."
                if run_with_spinner "Installing ComfyUI requirements.txt" \
                    bash -c 'umask 022 && "$1" -m pip install -r "$2"' _ "$py_bin" "${target_dir}/requirements.txt"; then
                    if [[ -n "$expected_stamp" && ! -L "$stamp_file" ]]; then
                        ( umask 022 && printf "%s\n" "$expected_stamp" > "$stamp_file" )
                    fi
                    success "ComfyUI requirements installed"
                else
                    warn "ComfyUI requirements installation failed — check ${LOG_FILE}. Skipping ComfyUI configuration and service setup."
                    COMFYUI_STATUS="failed"
                    return 0
                fi
            fi
        fi
    fi

    # 5. Stage, validate effective config + interpreter imports, and atomically publish ~/.vibe/media-config.json
    local force_cfg=0
    [[ "$COMFYUI_WANTED" == "true" ]] && force_cfg=1
    if ! write_and_validate_media_studio_config "$target_dir" "$py_bin" "$force_cfg"; then
        warn "ComfyUI handoff validation or ~/.vibe/media-config.json write failed — previous config preserved; skipping service setup"
        COMFYUI_STATUS="failed"
        return 0
    fi

    # Align installer state and systemd unit with the exact validated effective config
    COMFYUI_INSTALL_DIR="$VERIFIED_COMFY_DIR"
    COMFYUI_PYTHON_BIN="$VERIFIED_COMFY_PY"
    COMFYUI_AUTO_START_LOCAL="$VERIFIED_COMFY_AUTO_START"
    COMFYUI_BASE_URL="$VERIFIED_COMFY_BASE_URL"
    COMFYUI_IS_LOOPBACK="$VERIFIED_COMFY_IS_LOOPBACK"
    COMFYUI_PORT="$VERIFIED_COMFY_PORT"
    success "Configured ~/.vibe/media-config.json (localComfyDir=${COMFYUI_INSTALL_DIR}, baseUrl=${COMFYUI_BASE_URL}, autoStartLocal=${COMFYUI_AUTO_START_LOCAL})"

    # 6. Install optional systemd --user service using the verified interpreter and effective loopback port
    install_comfyui_user_service "$COMFYUI_INSTALL_DIR" "$COMFYUI_PYTHON_BIN" "$COMFYUI_PORT"

    COMFYUI_STATUS="installed"
    if [[ "$COMFYUI_IS_LOOPBACK" != "true" ]]; then
        success "Local ComfyUI installation passed checks (preserving remote baseUrl=${COMFYUI_BASE_URL}; on-demand local auto-start is inactive while remote endpoint is configured)"
    elif [[ "$COMFYUI_AUTO_START_LOCAL" == "true" ]]; then
        success "Media Studio ComfyUI ready on ${COMFYUI_BASE_URL} (auto-starts on demand when generating)"
    else
        success "Media Studio ComfyUI ready on ${COMFYUI_BASE_URL} (autoStartLocal=false — start manually in Media Studio or via systemd)"
    fi
}

# ─── Phase 13: Optional Security Tools ──────────────────────────────────────

install_optional_tools() {
    step "Optional Security Tools"

    info "Vibe includes binary analysis, exploitation, and CTF tools."
    info "These require optional system packages."

    local answer
    answer="$(ask_yn "Install optional security tools? (GDB, pwntools, ROPgadget)" "y")"
    if [[ "$answer" != "y" ]]; then
        info "Skipping optional security tools"
        return 0
    fi

    install_gdb
    install_pwntools
    install_ropgadget
    install_ghidra_prompt
}

install_gdb() {
    if command -v gdb &>/dev/null; then
        success "GDB is already installed"
    else
        if run_with_spinner "Installing GDB" pkg_install gdb; then
            success "GDB installed"
        else
            warn "GDB installation failed"
        fi
    fi

    # PWNDBG
    if [[ -d "$HOME/pwndbg" ]]; then
        success "PWNDBG is already cloned"
    else
        local answer
        answer="$(ask_yn "Install PWNDBG (enhanced GDB for exploit dev)?" "y")"
        if [[ "$answer" == "y" ]]; then
            info "Cloning + installing PWNDBG (this takes several minutes)..."
            if run_with_spinner "Cloning PWNDBG" \
                git clone https://github.com/pwndbg/pwndbg.git "$HOME/pwndbg"; then
                success "PWNDBG cloned to ~/pwndbg"
                cd "$HOME/pwndbg"
                if run_with_output "PWNDBG setup.sh" ./setup.sh; then
                    success "PWNDBG installed"
                else
                    warn "PWNDBG setup had issues — check ${LOG_FILE}"
                fi
                cd "$SCRIPT_DIR"
            else
                warn "PWNDBG clone failed"
            fi
        fi
    fi
}

install_pwntools() {
    if python3 -c "import pwn" &>/dev/null 2>&1; then
        success "pwntools is already installed"
        return 0
    fi

    local pip_flags=()
    if [[ "$DISTRO_FAMILY" == "arch" ]] || python3 -m pip install --help 2>&1 | grep -q "break-system-packages"; then
        if command -v pipx &>/dev/null; then
            if run_with_spinner "Installing pwntools via pipx" pipx install pwntools; then
                success "pwntools installed via pipx"
                return 0
            fi
        fi
        pip_flags=("--break-system-packages")
    fi

    if run_with_spinner "Installing pwntools via pip" \
        python3 -m pip install "${pip_flags[@]}" pwntools; then
        success "pwntools installed"
    else
        warn "pwntools install failed — try: pip3 install pwntools"
    fi
}

install_ropgadget() {
    if command -v ROPgadget &>/dev/null || python3 -c "import ropgadget" &>/dev/null 2>&1; then
        success "ROPgadget is already installed"
        return 0
    fi

    local pip_flags=()
    if [[ "$DISTRO_FAMILY" == "arch" ]] || python3 -m pip install --help 2>&1 | grep -q "break-system-packages"; then
        pip_flags=("--break-system-packages")
    fi

    if run_with_spinner "Installing ROPgadget via pip" \
        python3 -m pip install "${pip_flags[@]}" ROPgadget; then
        success "ROPgadget installed"
    else
        warn "ROPgadget install failed — try: pip3 install ROPgadget"
    fi
}

install_ghidra_prompt() {
    if command -v ghidra &>/dev/null || [[ -d /opt/ghidra ]] || [[ -d "$HOME/ghidra" ]]; then
        success "Ghidra appears to be installed"
        return 0
    fi

    info "Ghidra is NOT installed (enables full decompilation)."
    info "Without it, Vibe falls back to objdump/readelf."

    if [[ "$MODE" == "auto" ]]; then
        warn "Ghidra requires manual install: https://ghidra-sre.org/"
        return 0
    fi

    local answer
    answer="$(ask_yn "Show Ghidra install instructions?" "n")"
    if [[ "$answer" == "y" ]]; then
        case "$DISTRO_FAMILY" in
            arch)
                substep "yay -S ghidra  OR  download from https://ghidra-sre.org/"
                ;;
            *)
                substep "1. Install Java: sudo apt install openjdk-21-jdk"
                substep "2. Download Ghidra from https://ghidra-sre.org/"
                substep "3. Unzip to /opt/ghidra"
                substep "4. Set Ghidra Home in Vibe Settings"
                ;;
        esac
    fi
}

# ─── Phase 14: Final Verification ───────────────────────────────────────────

final_verification() {
    step "Verification"

    cd "$SCRIPT_DIR"

    local checks_passed=0
    local checks_total=0

    ((checks_total++))
    local node_v
    node_v="$(node --version 2>/dev/null || echo "none")"
    local node_major="${node_v#v}"
    node_major="${node_major%%.*}"
    if [[ "$node_major" =~ ^[0-9]+$ ]] && [[ $node_major -ge $NODE_MIN_MAJOR ]]; then
        success "Node.js ${node_v}"
        ((checks_passed++))
    else
        error "Node.js ${node_v} — need v${NODE_MIN_MAJOR}+"
    fi

    ((checks_total++))
    if command -v npm &>/dev/null; then
        success "npm $(npm --version)"
        ((checks_passed++))
    else
        error "npm not found"
    fi

    ((checks_total++))
    if command -v zig &>/dev/null; then
        success "Zig $(zig version 2>/dev/null || echo 'installed')"
        ((checks_passed++))
    else
        warn "Zig not found on PATH (expected ~/.local/bin/zig)"
        ((checks_passed++))  # non-blocking on unsupported arch/offline
    fi

    ((checks_total++))
    if [[ -d node_modules/electron ]]; then
        success "node_modules (electron present)"
        ((checks_passed++))
    else
        error "node_modules incomplete"
    fi

    ((checks_total++))
    if [[ -f dist/main/index.js ]] && [[ -f dist/renderer/index.html ]]; then
        success "Build output (dist/)"
        ((checks_passed++))
    else
        error "Build output missing"
    fi

    ((checks_total++))
    if [[ -d release ]] && ls release/*.AppImage release/*.deb 2>/dev/null | head -1 &>/dev/null; then
        success "Package output (release/)"
        ((checks_passed++))
    else
        warn "No packages in release/ — run: npm run package"
        ((checks_passed++))  # non-blocking
    fi

    ((checks_total++))
    if [[ -d node_modules/node-pty ]] && [[ -d node_modules/better-sqlite3 ]]; then
        success "Native modules (node-pty, better-sqlite3)"
        ((checks_passed++))
    else
        error "Native modules missing"
    fi

    ((checks_total++))
    if command -v ffmpeg &>/dev/null && command -v ffprobe &>/dev/null; then
        success "FFmpeg & ffprobe (Media Studio)"
        ((checks_passed++))
    else
        warn "FFmpeg/ffprobe missing — install ffmpeg for Media Studio video/image editing"
        ((checks_passed++))  # non-blocking
    fi

    ((checks_total++))
    if [[ ( "$COMFYUI_STATUS" == "installed" || "$COMFYUI_STATUS" == "detected" ) && -n "$COMFYUI_INSTALL_DIR" ]] && verify_effective_comfyui_handoff; then
        if [[ "$VERIFIED_COMFY_IS_LOOPBACK" != "true" ]]; then
            success "ComfyUI local (${VERIFIED_COMFY_DIR}, verified; remote baseUrl=${VERIFIED_COMFY_BASE_URL} preserved)"
        elif [[ "$VERIFIED_COMFY_AUTO_START" == "true" ]]; then
            success "ComfyUI local (${VERIFIED_COMFY_DIR}, verified, auto-start on demand at ${VERIFIED_COMFY_BASE_URL})"
        else
            success "ComfyUI local (${VERIFIED_COMFY_DIR}, verified, manual start — autoStartLocal=false)"
        fi
        ((checks_passed++))
    else
        warn "ComfyUI not configured locally (use --with-comfyui or connect Google Colab in Media Studio)"
        ((checks_passed++))  # non-blocking
    fi

    ((checks_total++))
    case "${OLLAMA_MODE:-}" in
        local)
            if curl -sf http://localhost:11434/api/tags &>/dev/null; then
                local mc
                mc="$(curl -sf http://localhost:11434/api/tags | python3 -c "
import sys,json
try: print(len(json.load(sys.stdin).get('models',[])))
except: print(0)
" 2>/dev/null)" || mc="0"
                success "Ollama local (${mc} models)"
            else
                warn "Ollama installed but not running"
            fi
            ((checks_passed++))
            ;;
        remote)
            if [[ -n "$OLLAMA_ENDPOINT" ]] && curl -sf "${OLLAMA_ENDPOINT}/api/tags" &>/dev/null; then
                success "Ollama remote (${OLLAMA_ENDPOINT})"
            else
                warn "Ollama remote (${OLLAMA_ENDPOINT}) — not reachable"
            fi
            ((checks_passed++))
            ;;
        *)
            warn "Ollama not configured"
            ((checks_passed++))
            ;;
    esac

    printf "\n"
    if [[ $checks_passed -eq $checks_total ]]; then
        printf "${GREEN}${BOLD}  ✓ All %d/%d checks passed${NC}\n" "$checks_passed" "$checks_total"
    else
        printf "${YELLOW}${BOLD}  ⚠ %d/%d checks passed${NC}\n" "$checks_passed" "$checks_total"
    fi
}

# ─── Summary ─────────────────────────────────────────────────────────────────

print_summary() {
    printf "\n"
    printf "${GREEN}${BOLD}"
    printf "   ╔═══════════════════════════════════════════════════════╗\n"
    printf "   ║              ✓  Vibe %s is ready!              ║\n" "${VIBE_VERSION}"
    printf "   ╚═══════════════════════════════════════════════════════╝${NC}\n"
    printf "\n"

    info "Quick start:"
    substep "${BOLD}Development:${NC}   npm run dev"
    substep "${BOLD}Production:${NC}    npm start"
    substep "${BOLD}Re-package:${NC}    npm run package"
    printf "\n"

    if [[ ( "$COMFYUI_STATUS" == "installed" || "$COMFYUI_STATUS" == "detected" ) && -n "$COMFYUI_INSTALL_DIR" && -f "${COMFYUI_INSTALL_DIR}/main.py" ]]; then
        info "Media Studio (ComfyUI + FFmpeg):"
        if [[ "$COMFYUI_IS_LOOPBACK" != "true" ]]; then
            substep "ComfyUI dir:   ${COMFYUI_INSTALL_DIR} (local checks passed; remote baseUrl=${COMFYUI_BASE_URL} preserved)"
        elif [[ "$COMFYUI_AUTO_START_LOCAL" == "true" ]]; then
            substep "ComfyUI dir:   ${COMFYUI_INSTALL_DIR} (auto-starts on demand at ${COMFYUI_BASE_URL} to keep VRAM free)"
        else
            substep "ComfyUI dir:   ${COMFYUI_INSTALL_DIR} (manual start — autoStartLocal=false)"
        fi
        substep "Add models:    ${COMFYUI_INSTALL_DIR}/models/checkpoints/"
        if [[ "$COMFYUI_SERVICE_INSTALLED" == true && -n "$COMFYUI_SERVICE_FILE" && -f "$COMFYUI_SERVICE_FILE" ]]; then
            substep "Always-on svc: systemctl --user enable --now vibe-comfyui.service (port ${COMFYUI_PORT})"
        fi
        printf "\n"
    fi

    case "${OLLAMA_MODE:-}" in
        local)
            info "Ollama (local):"
            substep "Ensure server is running: ollama serve"
            substep "Auto-detected at http://localhost:11434"
            ;;
        remote)
            info "Ollama (remote):"
            substep "Server: ${OLLAMA_ENDPOINT}"
            substep "Change URL in Vibe Settings if needed"
            ;;
        *)
            info "To enable local AI later:"
            substep "curl -fsSL https://ollama.com/install.sh | sh"
            substep "ollama serve && ollama pull qwen3-coder"
            ;;
    esac

    printf "\n"
    info "Logs: ${LOG_FILE}"
    printf "\n"
}

# ─── Main ────────────────────────────────────────────────────────────────────

MODE="auto"

usage() {
    printf "${BOLD}Usage:${NC} %s [OPTIONS]\n\n" "$0"
    printf "${BOLD}Options:${NC}\n"
    printf "  (no flags)     Full install (default; non-interactive)\n"
    printf "  --interactive  Run the wizard with prompts (-i)\n"
    printf "  --minimal      Core dependencies only (skips ComfyUI)\n"
    printf "  --with-ollama         Also install/configure Ollama\n"
    printf "  --with-comfyui        Install/configure local ComfyUI even in --minimal mode\n"
    printf "  --no-comfyui          Skip local ComfyUI Media Studio installation\n"
    printf "  --service-account     Opt in to legacy separate 'vibe-agent' system account (default: zero-root bwrap)\n"
    printf "  --no-service-account  Explicitly skip the legacy 'vibe-agent' service account (default)\n"
    printf "  --help                Show this help (-h)\n\n"
    printf "${BOLD}Remote Ollama:${NC}\n"
    printf "  To allow remote connections, start the Ollama server with:\n"
    printf "  ${CYAN}OLLAMA_HOST=0.0.0.0:11434 ollama serve${NC}\n"
}

main() {
    # Initialize OLLAMA_WANTED if not already set (e.g. by loop or env)
    [[ -z "${OLLAMA_WANTED:-}" ]] && OLLAMA_WANTED="false"
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --interactive|-i) MODE="interactive"; shift ;;
            --minimal) MODE="minimal"; shift ;;
            --auto)    shift ;;  # back-compat no-op: full install is the default
            --with-ollama) OLLAMA_WANTED="true"; shift ;;
            --with-comfyui) COMFYUI_WANTED="true"; shift ;;
            --no-comfyui) COMFYUI_WANTED="false"; shift ;;
            --service-account) SERVICE_ACCOUNT_WANTED="true"; shift ;;
            --no-service-account) SERVICE_ACCOUNT_WANTED="false"; shift ;;
            --help|-h) usage; exit 0 ;;
            *)
                error "Unknown option: $1"
                usage
                exit 1
                ;;
        esac
    done

    echo "=== Vibe Install — $(date) ===" > "$LOG_FILE"
    echo "Mode: $MODE" >> "$LOG_FILE"

    banner

    case "$MODE" in
        interactive) info "Interactive mode — you will be prompted for choices" ;;
        auto)        info "Auto mode — installing everything non-interactively" ;;
        minimal)     info "Minimal mode — core dependencies only" ;;
    esac
    printf "\n"

    detect_system               # Phase 1
    check_dns                   # DNS sanity check
    install_system_deps         # Phase 2
    install_nodejs              # Phase 3
    install_zig                 # Phase 4
    install_project_deps        # Phase 5
    install_vibe_mux            # Phase 6
    build_project               # Phase 7
    setup_tool_runner           # Phase 8: vibe-agent service account
    package_project             # Phase 9
    setup_ollama                # Phase 10
    configure_ollama_performance # Phase 11
    write_baseline_config        # Write ~/.vibe_config.json with defaults
    setup_media_studio          # Phase 12: ComfyUI + FFmpeg Media Studio
    install_optional_tools      # Phase 13
    final_verification          # Phase 14
    print_summary
}

main "$@"
