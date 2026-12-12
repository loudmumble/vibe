# Vibe Mobile — Roadmap (grounded in verified current state)

> Status: PLANNING / alignment doc. Build is a dedicated session. This is the referenceable
> map for it. Written 2026-06-25 after a code audit of the ACTUAL repo state — not greenfield.

## 0. Reality check — what already exists (verified)

This is **completion**, not a from-scratch build, and the framework decision is **already made**.

**Mobile client — `mobile/` (React Native + Expo, TypeScript, Zustand):**
- Expo ~55, RN 0.83, zustand 5. `App.tsx` (335 lines) wires bottom tabs (Files/Editor/AI/
  Terminal/Settings) + panels (Git, Search, Security, Process, Network, Exploit, Agent,
  CommandPalette, RemoteTerminal, OfflineGuard).
- `src/{components,stores,services,hooks,theme,types}` exist. Editor = CodeMirror 6 in WebView
  (Monaco doesn't run on mobile). Stores intended to share interfaces with desktop.

**Transport backbone — `src/main/api-server.ts` (785 lines), started at `index.ts:235`:**
- HTTP REST + WebSocket (PTY relay) + SSE event stream.
- **mTLS** (`resolveServerTLS`) + **channel-bound identity** from the CA-verified client cert
  via SPIFFE SAN / CN (`peerIdentity`) — matches the fleet security model exactly.
- Auth: client cert OR `VIBE_API_TOKEN` bearer fallback.
- Hand-written routes so far: `git`, `processes`, `orchestrator`, `orchestrator-state`,
  SSE `stream`, and **loop launch/status/abort** (fleet loop control).

**Fleet/kill-switch backbone — `src/main/fleet/`:**
- `darkwarden-client.ts`: `enroll`, `renew`, `mintChild` (attenuated child caps ⊆ parent),
  `denylist` (revocation poll = **the kill-switch**), SVID save/load, `autoRenew`.
- `fleet-manager.ts`: `bootstrap` (enroll), **denylist reaper** (terminates revoked loops =
  kill path), `registerWithMarshald`, `fleetFromEnv`.

## 1. Architecture decision — React Native is correct (NOT PWA), and here's the hard reason

The expanded scope (direct **darkwarden mTLS**, fleet control, kill-switch) makes this a
*verified* decision, not a preference:

- **A PWA/browser cannot present a client certificate programmatically.** `fetch`/`WebSocket`
  in browsers don't expose client-cert selection to JS; the security model is "identity from
  the TLS peer cert, NEVER self-asserted." A PWA structurally cannot do mTLS client-cert auth
  to darkwarden / api-server. **Disqualifying** for this project.
- **Secure key storage:** the darkwarden SVID/private key needs the hardware keystore
  (iOS Keychain / Android Keystore / StrongBox). PWAs have no equivalent.
- **Reliable push + background:** kill-switch alerts and fleet monitoring need APNs/FCM and
  background reconnect. PWA push (esp. iOS) is unreliable.
- **Biometric gate** for the kill-switch action — native only.

→ RN/Expo is right for **where the project wants to be**, and it's already the chosen, built
path. **No pivot.** Caveat carried into Phase 0: RN's default `fetch` also can't do client-cert
mTLS — a **native mTLS module** (OkHttp custom `SSLSocketFactory` w/ PKCS#12 on Android;
`URLSession` + `URLCredential` from a Keychain identity on iOS; or a gomobile shim around
`mtls-core`) is required for the darkwarden / api-server hops. This is the one genuinely native
piece — and it's required under ANY framework (browser/WebView/RN all lack programmatic
client-cert mTLS), so it does not bias the framework choice.

### Decided on vibe-mobile's OWN merits — explicitly NOT matched to Grimoire
Grimoire (the other shipped mobile app) is **Capacitor**; that is **irrelevant** to this choice
and we deliberately do **not** converge the two. Under the structured-anarchy **3-2-1 control
plane** model — `1 = desktop/web · 2 = Grimoire (infragents plugin) · 3 = Vibe (remote)` — the
three planes are **independent by design**. Sharing a framework/codebase across them creates a
**common-mode failure** for a safety-critical surface (the kill-switch), which is exactly what
3-2-1 exists to prevent. **Diversity of shells is a feature, not duplication to remove.** On its
own merits RN/Expo fits a phone remote-control surface whose UX ≠ the desktop 3-pane IDE, so there
is little real renderer-reuse to gain from Capacitor here.

(Editor aside — NOT a decision factor: Monaco is *officially unsupported* on mobile — it renders
in a WebView but touch/soft-keyboard/IME UX breaks down. The settled resolution, in both this app
and Grimoire, is **CodeMirror 6 on mobile**. Even "resolving" Monaco means replacing it, so it is
not reused under any framework; the editor question is closed and does not bear on the framework
choice — that rests on the 3-2-1 diversity argument above.)

### What IS shared across all three planes (and what is NOT)
- **NOT shared:** app framework, UI, shell. Heterogeneous on purpose (Electron / Capacitor / RN).
- **Shared — the control-plane contract:** the darkwarden protocol (`enroll`/`denylist`/`mintChild`)
  + State API surface. Each plane implements it **independently** as a portable control module
  (mirroring Grimoire's *infragents plugin* pattern); vibe-mobile carries an RN control module.
- **Shared — `mtls-core` as the identity primitive:** here the logic inverts — you want ONE
  audited crypto/identity core, not three divergent ones. Share the minimal security primitive +
  the protocol; diversify everything above it. Keep the shared core small/audited so it is not
  itself a common-mode liability.
- **Consequence:** vibe-mobile's **direct-to-darkwarden** kill path is plane #3's *independent*
  kill path — redundancy, not just latency.

What still shares cleanly desktop↔mobile WITHIN Vibe: **Zustand stores, types, the transport SDK,
and pure TS logic.** Only the view layer (RN components) is rebuilt — bounded, view-only.

### Grimoire reuse = KNOWLEDGE, not code/stack
Reuse Grimoire's hard-won **Android learnings**, not its codebase. Canonical reference:
`projects/grimoire/ANDROID.md` (~lines 102–126): files must live in shared/external storage
(`/storage/emulated/0/…`); SAF can't reach an app's private sandbox (Termux `~` trap); Android 11+
may need `MANAGE_EXTERNAL_STORAGE`; GrapheneOS Storage Scopes ≠ "All files access"; per-profile
isolation; release-signing keystore discipline. NOTE these apply to **phone-local** files only —
vibe-mobile's 11 desktop-dialog sites are mostly **host-filesystem** browsing via `/api/rpc`
(`listDir`/`file:*`), which needs **no** Android storage permissions.

## 2. Seam audit (desktop `electronAPI` / IPC) — what the mobile transport must cover

- **371 `invoke` (request/response) channels.** Every `ipcMain.handle` is uniform
  `(event, ...args) => result`, so a **single generic dispatcher** maps `{channel,args}` → the
  existing handler registry. All 371 become endpoints with one adapter — no per-channel work.
  (api-server currently hand-writes ~6 route groups; replace with the generic bridge.)
- **53 push/stream listeners**, four kinds:
  1. Real-time agent/inference streams — `orchestrator:stream` (18 emit sites, hot path),
     `orchestrator:chat-once:event`, `ai:*-stream-chunk`, `classic/qwencode/hermesagent/
     claudecode:*`, `mux:orchestrator-*`. **Must** stream over WS/SSE.
  2. Progress — benchmark / meta-harness / probe / graphify. Low volume, same channel.
  3. Host subprocess I/O — `pty:*`, `terminal:*`, `gdb:*`, `lsp:diagnostics` (the
     remote-terminal/debug use case; PTY-over-WS already exists).
  4. Desktop-shell/menu — `file:open`, `folder:open`, `menu:*`, `view:*`, `editor:toggle-*`,
     `decompiler:open`. **Not bridged** — Electron-menu signals, meaningless on mobile.
- **Host-bound primitives (a feature, not a blocker):** 145 `spawn/exec` (git, nmap, ss, ps,
  bash tools, graphify), 5 node-pty files → run on whichever host runs the backend = exactly
  what remote dev wants, **no change**. 11 native `dialog.show*` sites (`index.ts` ×4,
  `ipc.ts` ×7) → need a non-native file picker for remote clients (use existing `file:*`/
  `listDir` RPC). ~17 files emit `webContents.send` → centralize behind an **emit bus** that
  fans out to (a) the Electron window AND (b) WS/SSE subscribers.

## 3. Phases (grounded; what's done vs. to-do)

### Phase 0 — Transport completion (LAN HTTP/RPC/Send/SSE/WS DONE; native mTLS remains device-gated)
- [x] api-server mTLS + SPIFFE identity + PTY-WS + SSE — kept.
- [x] **Generic RPC & Send dispatchers** — `ipc-bridge.ts` wraps `ipcMain.handle` and `ipcMain.on` → `GET /api/channels`, `POST /api/rpc {channel,args}`, `POST /api/send {channel,args}` with sensitive-path & desktop-only channel enforcement (`src/main/api-server-security.test.ts`).
- [x] **Emit bus** — `installEmitTap(mainWindow)` wraps `webContents.send` → `GET /api/events` SSE of `{channel,args}` for ALL push events.
- [x] **Mobile Transport & Typed Remote SDK** (`mobile/src/services/transport.ts` + `mobile/src/services/vibeApi.ts`): full `rpc()`, `send()`, `subscribeEvents()`, `wsUrl()`, and desktop-only restriction guard verified by headless Jest contract tests (`parity-contract.test.ts`).
- [x] Non-native remote host file browser (`FileBrowser.tsx` with browse, open, save, create, rename, delete, and Link CWD via `orchestrator:set-cwd`).
- [ ] **Native mTLS module** in RN (client cert from darkwarden in the secure keystore) — the one genuinely-native Phase-0 piece; requires a physical Android/iOS device session & darkwarden CA.

### Track A — Vibe remote dev/monitoring/control (COMPLETE for LAN remote parity)
- [x] A1 wire mobile screens to `transport.ts` / `vibeApi.ts`: **AgentPanel** (all 22+ desktop agents & custom personas, Engine/Plan/Auto-Approve/Compaction/Iteration `0` controls, Sessions/Fork/Rewind, Slash commands, gold tool calls + green results, Context + `tok/s` meter), **WorkflowsPanel** (Spec-Kit, ICM Architect, Engineering), **TicketsPanel** (CRUD + Execute), **MemoryPanel** (OpenBrain CRUD + Compile), **RemoteHubPanel** (AutoResearch + presets, Code Auditor, Benchmarks), and **RemoteSettingsPanel** (Providers, Models, Permissions, Tool Runner, Secret Redaction, Sandbox, MCP).
- [x] A2 **Monitor + Control**: live `orchestrator:stream`, live **Tool Approval Cards** (`orchestrator:approval_request` → `POST /api/send`), live **Background Activity Monitor** (Stop / Retry / Stop All + opt-in toggles), and live **MCP Elicitation Modal**.
- [x] A3 remote terminal (`RemoteTerminal` over authenticated PTY-WS) + full remote file browser & editor saving (`file:write`, `file:rename`, `file:delete`, `orchestrator:set-cwd`).

### Track B — S-A fleet control layer (deferred to v1.2.0 / requires external darkwarden)
- [ ] B1 **fleet read**: consume State API (`:9877`) + `loopd` seeds (directives/projects/
      roster) → dashboards (agent/seed status, session inbox).
- [ ] B2 **fleet control**: issue directives / master-task actions.
- [ ] B3 **darkwarden DIRECT kill-switch** (see §4) — last, hardest-gated.
  Reuse the darkwarden protocol (`enroll`/`denylist`/`mintChild`) via the native mTLS module.

## 4. Kill-switch decision — DIRECT to darkwarden (confirmed) + guardrails

**Decision (confirmed):** mobile talks to **darkwarden directly** for the kill-switch. Correct:
darkwarden is the sole kill authority; an extra hop only adds latency on the one path where
latency is least acceptable. No meaningful benefit to routing through command-center.

Guardrails (required):
- Mobile presents a darkwarden-minted cert with a **narrowly-scoped, revocable** kill capability.
- **Biometric + explicit confirm + audit-log** on every kill action.
- **Handle darkwarden-unreachable explicitly** (surface reachability; the kill can't be faked
  offline). Consider darkwarden HA so the kill path isn't single-pointed.

## 5. Testing strategy — automate everything reachable by RPC

Because the whole surface routes through the api-server RPC/event contract:
- **~95% headless contract/integration tests** drive the **same `@vibe/transport` SDK** the app
  uses, asserting responses + stream-event sequences for every channel. No device farm.
  "Anything reachable via API/RPC is automatable" is literally true — it's the same surface.
- **ADB only for the genuinely native shell:** launch, permissions, deep links, lifecycle,
  push. A thin, fixed set.
- Make the **API contract a versioned artifact** so app + tests bind to it.

## 6. Recommended order & resolved decisions

Order: **Phase 0 → A1 → A2(monitor) → B1 → A2(control)/A3 → B2 → B3(kill-switch last).**
Read before write before kill, on both tracks.

Resolved: framework = **RN/Expo** (verified, already built); kill-switch = **direct darkwarden**
(confirmed). Open: darkwarden HA for kill-path resilience.

## 7. Housekeeping noted during the audit
- `mobile/CLAUDE.md` drift: says "Primary language: Go" (copy-paste from the boot loader; it's
  an RN/TS app) and "Expo SDK 53" while `package.json` is ~55. Fix in the build session.

---

## 8. Pre-Release Manual Test Runbook & Outstanding Items (v1.1.1)

Everything below is **manual** — what remains before this version is release-confirmed.
Automated coverage (tsc, 285 unit tests, build, publisher dry-run, the bash-wall + seam
tests, the headless desktop boot smoke) is already green; these are the human-in-the-loop checks.

### 8.1 Desktop — connect the phone (no env var / launch command)
Mobile access is configured entirely in-app:
1. Desktop → **Settings → Mobile**.
2. Toggle **Enable mobile bridge** (on by default), then **Expose on local network (LAN)** →
   a token is auto-generated. (Adjust API/WS ports only if 3101/3100 conflict.)
3. The panel shows the live status + the exact URL(s) to use, e.g. `http://<lan-ip>:3101`.
4. On the phone: **Vibe Mobile → Connection** → enter that URL + the access token.

PASS: status shows "Running on 0.0.0.0:3101"; phone connects. FAIL: stuck "Stopped" / phone can't connect.

### 8.2 Mobile — core functional pass (the real deliverable)
Run: `cd mobile && npm install && npm start` (or `npm run android`).

| # | Item | How | PASS / FAIL |
|---|------|-----|-------------|
| M1 | App boots | launch (Expo / emulator / device) | launches, no red-screen |
| M2 | Connect | §8.1 | connected, live data |
| M3 | **Remote agentic run** | Agent panel → pick an agent → send a prompt | `202` accepted; **live transcript streams in** (SSE `orchestrator:stream`); final messages on completion. *Confirm the selected agent (e.g. atlas) is the one that runs.* |
| M4 | Editor | open/edit a file (CodeMirror WebView) | loads + edits over the bridge |
| M5 | Git | status / commit | live git state |
| M6 | Files | FileBrowser incl. remote-host browse | lists/opens remote files |
| M7 | Terminal | RemoteTerminal | real PTY over WS |
| M8 | Processes | ProcessManager | live desktop process list |
| M9 | AI chat | AIPanel | streams from configured provider |
| M10 | Search | SearchPanel | results from the desktop |
| M11 | Exploit-gen | ExploitGenerator | payload templates render/generate |
| M12 | Self-contained | NetworkAnalyzer (needs phone internet), SecurityTools (static) | function standalone |
| M13 | Lifecycle | background → foreground; drop/regain network | SSE auto-reconnects (~5s); push notifications fire |

Run-path is verified wired desktop-side (handleOrchestrator → orchestratorRunFn → engine;
`orchestrator:stream` → installEmitTap → onClientEmit → `/api/events` SSE → phone). M3 is a
confirmation, not a discovery.

### 8.3 Desktop — remaining visual/click-through confirmations (this version)
Rebuild first (`git pull && npm install && npm run build && npm run package`) — the running
deb/AppImage must be regenerated to show source changes.

- Titlebar: 4 parent sections (AI/RESEARCH/DEV/SEC), no overflow scrollbar, labels intact,
  window controls visible, titlebar drag moves the window.
- Right-panel header: custom theme-fit navbar icons (not emoji), tinted per group.
- Settings → About + Help → About: real app icon, `v1.1.1`, current feature list.
- The 3 audit fixes: SkillTree category % non-zero; Tutor transcript persists across lesson
  switch/reopen; ArchMentor surfaces build errors (no silent revert) + Install button.
- (Optional) gate smoke: an agent `git push github …` / `gh …` is blocked; `git push origin` works.

### 8.4 Deferred to v1.2.0 (NOT in this release)
- **Fleet / agent remote-control (darkwarden/structured-anarchy):** mobile entry point removed
  (FleetPanel + services retained in-tree); re-enable after the public GitHub release.
- Publish click-through (`E1`) is done **with this repo** once the GitHub repo + token exist.
- Live mTLS / `/marshal` loop dispatch (needs a real darkwarden).

### 8.5 Doc housekeeping (noted, not test items)
- `mobile/CLAUDE.md` still says "Primary language: Go" / "Expo SDK 53" (copy-paste drift;
  it's an RN/TS app on SDK ~55) — correct during the mobile sprint.

_Added 2026-06-27 (v1.1.1)._
