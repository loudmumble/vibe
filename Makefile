# ============================================================================
# Vibe — Makefile
# ============================================================================
# Single-command targets for setup, development, building, and packaging.
#
# Usage:
#   make install    One-command full install (default, non-interactive)
#   make install-interactive   Full install via the wizard (prompts)
#   make dev        Start development mode (Electron + Vite hot reload)
#   make build      Build for production
#   make package    Package as AppImage + .deb + .rpm
#   make clean      Remove build artifacts
#   make nuke       Remove everything (node_modules + build)
#   make status     Show system status and readiness
# ============================================================================

.PHONY: install install-interactive install-minimal install-ollama dev build build-mux package clean nuke status build-runner install-service uninstall-service \
        rebuild-native typecheck test help

# Default target
.DEFAULT_GOAL := help

# ─── Setup ───────────────────────────────────────────────────────────────────

install: ## Full install (default, non-interactive)
	@./install.sh

install-interactive: ## Full install via the wizard (prompts)
	@./install.sh --interactive

install-ollama: ## Full install including Ollama + models
	@./install.sh --with-ollama

install-minimal: ## Core dependencies only, no optional tools
	@./install.sh --minimal

install-service: ## Create vibe-agent account + tool-runner service (requires sudo)
	sudo bash ./scripts/setup-tool-runner.sh --runner dist/tool-runner/vibe-tool-runner.js --user "$$USER"

uninstall-service: ## Remove the tool-runner service (keeps the account)
	sudo bash ./scripts/setup-tool-runner.sh --uninstall


# ─── Development ─────────────────────────────────────────────────────────────

dev: ## Start development mode (Electron + Vite hot reload)
	npm run dev

start: ## Run production build
	npm start

# ─── Build ───────────────────────────────────────────────────────────────────

build: ## Build renderer (Vite) + main process (TypeScript) + CLI + tool-runner
	npm run build

build-renderer: ## Build renderer only (Vite)
	npm run build:renderer

build-main: ## Build main process only (TypeScript)
	npm run build:main

build-runner: ## Build the vibe-agent tool runner bundle
	npm run build:runner

build-mux: ## Build the Rust vibe-mux native TUI binary
	npm run build:mux

# ─── Package ─────────────────────────────────────────────────────────────────

package: ## Package as distributable (AppImage + .deb + .rpm)
	npm run package

# ─── Quality ─────────────────────────────────────────────────────────────────

typecheck: ## Run TypeScript type checking across renderer, main, and CLI
	npm run typecheck
	npx tsc -p tsconfig.main.json --noEmit
	npx tsc -p tsconfig.cli.json --noEmit

test: ## Run Vitest test suite
	npm test

# ─── Native Modules ─────────────────────────────────────────────────────────

rebuild-native: ## Rebuild native modules (node-pty, better-sqlite3) for Electron
	npx --yes @electron/rebuild -f -w node-pty
	npx --yes @electron/rebuild -f -w better-sqlite3

# ─── Cleanup ─────────────────────────────────────────────────────────────────

clean: ## Remove build artifacts (dist/ and release/)
	rm -rf dist/ release/

nuke: clean ## Remove everything (node_modules + build artifacts)
	rm -rf node_modules/
	rm -f package-lock.json
	rm -f .install.log

# ─── Status ──────────────────────────────────────────────────────────────────

status: ## Show system readiness status
	@printf "\n\033[1;36m━━━ Vibe System Status ━━━\033[0m\n\n"
	@printf "  Node.js:        %s\n" "$$(node --version 2>/dev/null || echo 'NOT INSTALLED')"
	@printf "  npm:            %s\n" "$$(npm --version 2>/dev/null || echo 'NOT INSTALLED')"
	@printf "  g++:            %s\n" "$$(g++ --version 2>/dev/null | head -1 || echo 'NOT INSTALLED')"
	@printf "  Python:         %s\n" "$$(python3 --version 2>/dev/null || echo 'NOT INSTALLED')"
	@printf "  Ollama:         %s\n" "$$(ollama --version 2>/dev/null || echo 'NOT INSTALLED')"
	@printf "  GDB:            %s\n" "$$(gdb --version 2>/dev/null | head -1 || echo 'NOT INSTALLED')"
	@printf "  node_modules:   %s\n" "$$(test -d node_modules && echo 'present' || echo 'MISSING')"
	@printf "  dist/main:      %s\n" "$$(test -f dist/main/index.js && echo 'built' || echo 'NOT BUILT')"
	@printf "  dist/renderer:  %s\n" "$$(test -f dist/renderer/index.html && echo 'built' || echo 'NOT BUILT')"
	@printf "  dist/cli:       %s\n" "$$(test -f dist/cli/vibe.js && echo 'built' || echo 'NOT BUILT')"
	@printf "\n"
	@if curl -s http://localhost:11434/api/tags > /dev/null 2>&1; then \
		printf "  Ollama server:  \033[0;32mrunning\033[0m\n"; \
		printf "  Models:         %s\n" "$$(curl -s http://localhost:11434/api/tags | python3 -c "import sys,json;d=json.load(sys.stdin);print(', '.join(m['name'].split(':')[0] for m in d.get('models',[])))" 2>/dev/null || echo 'unknown')"; \
	else \
		printf "  Ollama server:  \033[0;31mnot running\033[0m\n"; \
	fi
	@printf "\n"

# ─── Help ────────────────────────────────────────────────────────────────────

help: ## Show this help message
	@printf "\n\033[1;35m   Vibe — Available Commands\033[0m\n\n"
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "   \033[36m%-18s\033[0m %s\n", $$1, $$2}'
	@printf "\n   \033[2mFirst time? Run:  make install\033[0m\n\n"
