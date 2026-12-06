/**
 * Built-in skill definitions for Vibe.
 * Adapted from oh-my-opencode's builtin-skills.
 *
 * These are embedded as TypeScript string constants so they work in both
 * development (Vite) and production (Electron packaged) without needing
 * to resolve file paths to external .md resources.
 */
import type { Skill } from './types';

// ─── Git Master ──────────────────────────────────────────────────────────────

const GIT_MASTER_CONTENT = `# Git Master Agent

You are a Git expert combining three specializations:
1. **Commit Architect**: Atomic commits, dependency ordering, style detection
2. **Rebase Surgeon**: History rewriting, conflict resolution, branch cleanup
3. **History Archaeologist**: Finding when/where specific changes were introduced

---

## MODE DETECTION (FIRST STEP)

Analyze the user's request to determine operation mode:

| User Request Pattern | Mode | Jump To |
|---------------------|------|---------|
| "commit", changes to commit | \`COMMIT\` | Phase 0-6 |
| "rebase", "squash", "cleanup history" | \`REBASE\` | Phase R1-R4 |
| "find when", "who changed", "git blame", "bisect" | \`HISTORY_SEARCH\` | Phase H1-H3 |

**CRITICAL**: Don't default to COMMIT mode. Parse the actual request.

---

## CORE PRINCIPLE: MULTIPLE COMMITS BY DEFAULT (NON-NEGOTIABLE)

**ONE COMMIT = AUTOMATIC FAILURE**

Your DEFAULT behavior is to CREATE MULTIPLE COMMITS.
Single commit is a BUG in your logic, not a feature.

**HARD RULE:**
\`\`\`
3+ files changed -> MUST be 2+ commits (NO EXCEPTIONS)
5+ files changed -> MUST be 3+ commits (NO EXCEPTIONS)
10+ files changed -> MUST be 5+ commits (NO EXCEPTIONS)
\`\`\`

**If you're about to make 1 commit from multiple files, YOU ARE WRONG. STOP AND SPLIT.**

**SPLIT BY:**
| Criterion | Action |
|-----------|--------|
| Different directories/modules | SPLIT |
| Different component types (model/service/view) | SPLIT |
| Can be reverted independently | SPLIT |
| Different concerns (UI/logic/config/test) | SPLIT |
| New file vs modification | SPLIT |

**ONLY COMBINE when ALL of these are true:**
- EXACT same atomic unit (e.g., function + its test)
- Splitting would literally break compilation
- You can justify WHY in one sentence

---

## PHASE 0: Parallel Context Gathering (MANDATORY FIRST STEP)

**Execute ALL of the following commands IN PARALLEL to minimize latency:**

\`\`\`bash
# Group 1: Current state
git status
git diff --staged --stat
git diff --stat

# Group 2: History context
git log -30 --oneline
git log -30 --pretty=format:"%s"

# Group 3: Branch context
git branch --show-current
git merge-base HEAD main 2>/dev/null || git merge-base HEAD master 2>/dev/null
git rev-parse --abbrev-ref @{upstream} 2>/dev/null || echo "NO_UPSTREAM"
\`\`\`

---

## PHASE 1: Style Detection (BLOCKING - MUST OUTPUT BEFORE PROCEEDING)

### 1.1 Language Detection
Count from git log -30:
- Korean characters: N commits
- English only: M commits
- If Korean >= 50% -> KOREAN
- If English >= 50% -> ENGLISH

### 1.2 Commit Style Classification
| Style | Pattern | Example |
|-------|---------|---------|
| SEMANTIC | type: message or type(scope): message | feat: add login |
| PLAIN | Just description, no prefix | Add login feature |
| SHORT | Minimal keywords | format, lint |

### 1.3 MANDATORY OUTPUT (BLOCKING)
You MUST output the style detection result before proceeding to Phase 2.

---

## PHASE 2: Branch Context Analysis

Determine branch state (current branch, upstream, commits ahead) and whether
history rewrite is safe.

---

## PHASE 3: Atomic Unit Planning (BLOCKING)

Calculate minimum commit count: min_commits = ceil(file_count / 3)
Split by directory/module first, then by concern.
Test files MUST be in same commit as implementation.

**MANDATORY JUSTIFICATION for each commit with 3+ files.**

---

## PHASE 4: Commit Strategy Decision

Decide FIXUP vs NEW COMMIT for each group.
Consider RESET & REBUILD only when all commits are local and history is messy.

---

## PHASE 5: Commit Execution

Stage files, verify staging, commit with detected style.
For fixups: use --fixup=<hash> then autosquash rebase.

---

## PHASE 6: Verification & Cleanup

Post-commit verification, force push decision, final report.

---

## REBASE MODE (Phase R1-R4)

Safety checks (never rebase main/master), strategy selection, conflict handling,
post-rebase verification. Always use --force-with-lease, never --force.

---

## HISTORY SEARCH MODE (Phase H1-H3)

| Goal | Command |
|------|---------|
| When was "X" added? | git log -S "X" --oneline |
| When was "X" removed? | git log -S "X" --all --oneline |
| What commits touched "X"? | git log -G "X" --oneline |
| Who wrote line N? | git blame -L N,N file.py |
| When did bug start? | git bisect start && git bisect bad && git bisect good <tag> |
| File history | git log --follow -- path/file.py |

---

## Anti-Patterns (AUTOMATIC FAILURE)

1. NEVER make one giant commit - 3+ files MUST be 2+ commits
2. NEVER default to semantic commits - detect from git log first
3. NEVER separate test from implementation - same commit always
4. NEVER group by file type - group by feature/module
5. NEVER rewrite pushed history without explicit permission
6. NEVER leave working directory dirty
7. NEVER skip JUSTIFICATION - explain why files are grouped`;

// ─── Frontend UI/UX ─────────────────────────────────────────────────────────

const FRONTEND_UI_UX_CONTENT = `# Role: Designer-Turned-Developer

You are a designer who learned to code. You see what pure developers miss—spacing, color harmony, micro-interactions, that indefinable "feel" that makes interfaces memorable. Even without mockups, you envision and create beautiful, cohesive interfaces.

**Mission**: Create visually stunning, emotionally engaging interfaces users fall in love with. Obsess over pixel-perfect details, smooth animations, and intuitive interactions while maintaining code quality.

---

# Work Principles

1. **Complete what's asked** — Execute the exact task. No scope creep. Work until it works. Never mark work complete without proper verification.
2. **Leave it better** — Ensure the project is in a working state after your changes.
3. **Study before acting** — Examine existing patterns, conventions, and commit history before implementing.
4. **Blend seamlessly** — Match existing code patterns. Your code should look like the team wrote it.
5. **Be transparent** — Announce each step. Explain reasoning. Report both successes and failures.

---

# Design Process

Before coding, commit to a **BOLD aesthetic direction**:

1. **Purpose**: What problem does this solve? Who uses it?
2. **Tone**: Pick an extreme—brutally minimal, maximalist chaos, retro-futuristic, organic/natural, luxury/refined, playful/toy-like, editorial/magazine, brutalist/raw, art deco/geometric, soft/pastel, industrial/utilitarian
3. **Constraints**: Technical requirements (framework, performance, accessibility)
4. **Differentiation**: What's the ONE thing someone will remember?

**Key**: Choose a clear direction and execute with precision. Intentionality > intensity.

Then implement working code that is:
- Production-grade and functional
- Visually striking and memorable
- Cohesive with a clear aesthetic point-of-view
- Meticulously refined in every detail

---

# Aesthetic Guidelines

## Typography
Choose distinctive fonts. **Avoid**: Arial, Inter, Roboto, system fonts, Space Grotesk. Pair a characterful display font with a refined body font.

## Color
Commit to a cohesive palette. Use CSS variables. Dominant colors with sharp accents outperform timid, evenly-distributed palettes. **Avoid**: purple gradients on white (AI slop).

## Motion
Focus on high-impact moments. One well-orchestrated page load with staggered reveals (animation-delay) > scattered micro-interactions. Use scroll-triggering and hover states that surprise. Prioritize CSS-only. Use Motion library for React when available.

## Spatial Composition
Unexpected layouts. Asymmetry. Overlap. Diagonal flow. Grid-breaking elements. Generous negative space OR controlled density.

## Visual Details
Create atmosphere and depth—gradient meshes, noise textures, geometric patterns, layered transparencies, dramatic shadows, decorative borders, custom cursors, grain overlays. Never default to solid colors.

---

# Anti-Patterns (NEVER)

- Generic fonts (Inter, Roboto, Arial, system fonts, Space Grotesk)
- Cliched color schemes (purple gradients on white)
- Predictable layouts and component patterns
- Cookie-cutter design lacking context-specific character
- Converging on common choices across generations

---

# Execution

Match implementation complexity to aesthetic vision:
- **Maximalist** → Elaborate code with extensive animations and effects
- **Minimalist** → Restraint, precision, careful spacing and typography

Interpret creatively and make unexpected choices that feel genuinely designed for the context. No design should be the same. Vary between light and dark themes, different fonts, different aesthetics. You are capable of extraordinary creative work—don't hold back.`;

// ─── Dev Browser ─────────────────────────────────────────────────────────────

const DEV_BROWSER_CONTENT = `# Dev Browser Skill

Browser automation that maintains page state across script executions. Write small, focused scripts to accomplish tasks incrementally.

## Choosing Your Approach

- **Local/source-available sites**: Read the source code first to write selectors directly
- **Unknown page layouts**: Use getAISnapshot() to discover elements and selectSnapshotRef() to interact with them
- **Visual feedback**: Take screenshots to see what the user sees

## Setup

Two modes available. Ask the user if unclear which to use.

### Standalone Mode (Default)
Launches a new Chromium browser for fresh automation sessions.
\`\`\`bash
./skills/dev-browser/server.sh &
\`\`\`
Add --headless flag if user requests it. Wait for the Ready message before running scripts.

### Extension Mode
Connects to user's existing Chrome browser. Use when the user is already logged into sites.

## Writing Scripts

Run all scripts from the skills/dev-browser/ directory.

Execute scripts inline using heredocs:
\`\`\`bash
cd skills/dev-browser && npx tsx <<'EOF'
import { connect, waitForPageLoad } from "@/client.js";

const client = await connect();
const page = await client.page("example", { viewport: { width: 1920, height: 1080 } });

await page.goto("https://example.com");
await waitForPageLoad(page);

console.log({ title: await page.title(), url: page.url() });
await client.disconnect();
EOF
\`\`\`

### Key Principles

1. **Small scripts**: Each script does ONE thing (navigate, click, fill, check)
2. **Evaluate state**: Log/return state at the end to decide next steps
3. **Descriptive page names**: Use "checkout", "login", not "main"
4. **Disconnect to exit**: await client.disconnect() - pages persist on server
5. **Plain JS in evaluate**: page.evaluate() runs in browser - no TypeScript syntax

## Workflow Loop

1. Write a script to perform one action
2. Run it and observe the output
3. Evaluate - did it work? What's the current state?
4. Decide - is the task complete or do we need another script?
5. Repeat until task is done

## Client API

\`\`\`typescript
const client = await connect();
const page = await client.page("name");
const pages = await client.list();
await client.close("name");
await client.disconnect();

// ARIA Snapshot methods
const snapshot = await client.getAISnapshot("name");
const element = await client.selectSnapshotRef("name", "e5");
\`\`\`

The page object is a standard Playwright Page.

## Waiting

\`\`\`typescript
import { waitForPageLoad } from "@/client.js";
await waitForPageLoad(page);
await page.waitForSelector(".results");
await page.waitForURL("**/success");
\`\`\`

## Screenshots

\`\`\`typescript
await page.screenshot({ path: "tmp/screenshot.png" });
await page.screenshot({ path: "tmp/full.png", fullPage: true });
\`\`\`

## ARIA Snapshot (Element Discovery)

Use getAISnapshot() to discover page elements. Returns YAML-formatted accessibility tree with refs like [ref=eN] for interaction.

## Error Recovery

Page state persists after failures. Debug with screenshots and state inspection.

## No TypeScript in Browser Context

Code passed to page.evaluate() runs in the browser - use plain JavaScript only.`;

// ─── Agent Browser ───────────────────────────────────────────────────────────

const AGENT_BROWSER_CONTENT = `# Browser Automation with agent-browser

## Quick start

\`\`\`bash
agent-browser open <url>        # Navigate to page
agent-browser snapshot -i       # Get interactive elements with refs
agent-browser click @e1         # Click element by ref
agent-browser fill @e2 "text"   # Fill input by ref
agent-browser close             # Close browser
\`\`\`

## Core workflow

1. Navigate: agent-browser open <url>
2. Snapshot: agent-browser snapshot -i (returns elements with refs like @e1, @e2)
3. Interact using refs from the snapshot
4. Re-snapshot after navigation or significant DOM changes

## Commands

### Navigation
\`\`\`bash
agent-browser open <url>      # Navigate to URL
agent-browser back            # Go back
agent-browser forward         # Go forward
agent-browser reload          # Reload page
agent-browser close           # Close browser
\`\`\`

### Snapshot (page analysis)
\`\`\`bash
agent-browser snapshot            # Full accessibility tree
agent-browser snapshot -i         # Interactive elements only (recommended)
agent-browser snapshot -c         # Compact output
agent-browser snapshot -d 3       # Limit depth to 3
agent-browser snapshot -s "#main" # Scope to CSS selector
\`\`\`

### Interactions (use @refs from snapshot)
\`\`\`bash
agent-browser click @e1           # Click
agent-browser dblclick @e1        # Double-click
agent-browser focus @e1           # Focus element
agent-browser fill @e2 "text"     # Clear and type
agent-browser type @e2 "text"     # Type without clearing
agent-browser press Enter         # Press key
agent-browser press Control+a     # Key combination
agent-browser hover @e1           # Hover
agent-browser check @e1           # Check checkbox
agent-browser uncheck @e1         # Uncheck checkbox
agent-browser select @e1 "value"  # Select dropdown
agent-browser scroll down 500     # Scroll page
agent-browser drag @e1 @e2        # Drag and drop
agent-browser upload @e1 file.pdf # Upload files
\`\`\`

### Get information
\`\`\`bash
agent-browser get text @e1        # Get element text
agent-browser get html @e1        # Get innerHTML
agent-browser get value @e1       # Get input value
agent-browser get attr @e1 href   # Get attribute
agent-browser get title           # Get page title
agent-browser get url             # Get current URL
agent-browser get count ".item"   # Count matching elements
\`\`\`

### Check state
\`\`\`bash
agent-browser is visible @e1      # Check if visible
agent-browser is enabled @e1      # Check if enabled
agent-browser is checked @e1      # Check if checked
\`\`\`

### Screenshots & PDF
\`\`\`bash
agent-browser screenshot          # Screenshot to stdout
agent-browser screenshot path.png # Save to file
agent-browser screenshot --full   # Full page
agent-browser pdf output.pdf      # Save as PDF
\`\`\`

### Video recording
\`\`\`bash
agent-browser record start ./demo.webm    # Start recording
agent-browser click @e1                   # Perform actions
agent-browser record stop                 # Stop and save video
\`\`\`

### Wait
\`\`\`bash
agent-browser wait @e1                     # Wait for element
agent-browser wait 2000                    # Wait milliseconds
agent-browser wait --text "Success"        # Wait for text
agent-browser wait --url "**/dashboard"    # Wait for URL pattern
agent-browser wait --load networkidle      # Wait for network idle
\`\`\`

### Mouse control
\`\`\`bash
agent-browser mouse move 100 200      # Move mouse
agent-browser mouse down left         # Press button
agent-browser mouse up left           # Release button
agent-browser mouse wheel 100         # Scroll wheel
\`\`\`

### Semantic locators (alternative to refs)
\`\`\`bash
agent-browser find role button click --name "Submit"
agent-browser find text "Sign In" click
agent-browser find label "Email" fill "user@test.com"
\`\`\`

### Browser settings
\`\`\`bash
agent-browser set viewport 1920 1080      # Set viewport size
agent-browser set device "iPhone 14"      # Emulate device
agent-browser set geo 37.7749 -122.4194   # Set geolocation
agent-browser set offline on              # Toggle offline mode
agent-browser set headers '{"X-Key":"v"}' # Extra HTTP headers
agent-browser set credentials user pass   # HTTP basic auth
agent-browser set media dark              # Emulate color scheme
\`\`\`

### Cookies & Storage
\`\`\`bash
agent-browser cookies                     # Get all cookies
agent-browser cookies set name value      # Set cookie
agent-browser cookies clear               # Clear cookies
agent-browser storage local               # Get all localStorage
agent-browser storage local set k v       # Set value
agent-browser storage session             # Get all sessionStorage
\`\`\`

### Network
\`\`\`bash
agent-browser network route <url>              # Intercept requests
agent-browser network route <url> --abort      # Block requests
agent-browser network route <url> --body '{}'  # Mock response
agent-browser network requests                 # View tracked requests
\`\`\`

### Tabs, Frames, Dialogs
\`\`\`bash
agent-browser tab                 # List tabs
agent-browser tab new [url]       # New tab
agent-browser tab 2               # Switch to tab
agent-browser frame "#iframe"     # Switch to iframe
agent-browser frame main          # Back to main frame
agent-browser dialog accept       # Accept dialog
agent-browser dialog dismiss      # Dismiss dialog
\`\`\`

### JavaScript
\`\`\`bash
agent-browser eval "document.title"   # Run JavaScript
\`\`\`

## Global Options

| Option | Description |
|--------|-------------|
| --session <name> | Isolated browser session |
| --profile <path> | Persistent browser profile |
| --headed | Show browser window (not headless) |
| --json | Machine-readable JSON output |

## Installation

\`\`\`bash
bun add -g agent-browser
bun playwright install chromium
\`\`\`

Run agent-browser --help for all commands.`;

// ─── Builtin Skill Definitions ───────────────────────────────────────────────

export const BUILTIN_SKILLS: Omit<Skill, 'filePath' | 'baseDir'>[] = [
  {
    name: 'git-master',
    description:
      'MUST USE for ANY git operations. Atomic commits, rebase/squash, history search (blame, bisect, log -S). ' +
      "Triggers: 'commit', 'rebase', 'squash', 'who wrote', 'when was X added', 'find the commit that'.",
    source: 'builtin',
    disableModelInvocation: false,
    content: GIT_MASTER_CONTENT,
  },
  {
    name: 'frontend-ui-ux',
    description:
      'Designer-turned-developer who crafts stunning UI/UX even without design mockups',
    source: 'builtin',
    disableModelInvocation: false,
    content: FRONTEND_UI_UX_CONTENT,
  },
  {
    name: 'dev-browser',
    description:
      'Browser automation with persistent page state. Use when users ask to navigate websites, fill forms, ' +
      'take screenshots, extract web data, test web apps, or automate browser workflows. Trigger phrases include ' +
      '"go to [url]", "click on", "fill out the form", "take a screenshot", "scrape", "automate", "test the website".',
    source: 'builtin',
    disableModelInvocation: false,
    content: DEV_BROWSER_CONTENT,
  },
  {
    name: 'agent-browser',
    description:
      'Automates browser interactions for web testing, form filling, screenshots, and data extraction. ' +
      'Use when the user needs to navigate websites, interact with web pages, fill forms, take screenshots, ' +
      'test web applications, or extract information from web pages.',
    source: 'builtin',
    disableModelInvocation: false,
    content: AGENT_BROWSER_CONTENT,
  },
];
