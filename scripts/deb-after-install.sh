#!/usr/bin/env bash
set -euo pipefail

# Post-install helper for Vibe .deb packages.
# Verifies desktop integration and prints optional local tool availability without modifying system config.

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi

if command -v gtk-update-icon-cache >/dev/null 2>&1 && [ -d /usr/share/icons/hicolor ]; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi

echo "Vibe installed successfully."
echo "Optional local tool status:"
for tool in ollama bwrap podman docker gdb ghidra r2; do
  if command -v "$tool" >/dev/null 2>&1; then
    echo "  [OK]   $tool ($(command -v "$tool"))"
  else
    echo "  [INFO] $tool not found (optional)"
  fi
done
