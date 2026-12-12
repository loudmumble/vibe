---
name: show-me
description: Help the user understand the current topic visually with concise diagrams, code-shape sketches.
category: design
---

# Show Me

Help the user understand the current topic of conversation visually. Skip the preamble and keep prose brief. Pick the smallest view that makes the key point clear.

## Pick the smallest useful visual

- Show logic or an algorithm as pseudocode:

```text
on(save)
  if content is unchanged
    return cached result
  write new content
  return fresh result
```

- Show runtime control flow as a call tree:

```text
submitForm
  createSession
    persistPrompt
    launchAgent
  navigateToSession
```

- Show UI structure as a component tree, including state and module boundaries that matter:

```tsx
<SessionPage> (apps/example/src/routes/session.tsx)
  useSessionEvents()
  <SessionToolbar>
    <RunSkillButton> (packages/ui)
```

- Show file responsibility or a broad refactor as a shallow file tree:

```text
src/
├── commands/       # parses user actions
├── sessions/       # owns session state
└── transport/      # sends API requests
```

- Show component interaction, control flow, or data flow with a crisp ASCII / text sequence or flow diagram (Vibe's chat renderer renders fenced `text` blocks reliably without requiring a Mermaid plugin):

```text
User ──► UI (OrchestratorPanel) ──► Main IPC (expandSlashCommand) ──► Engine
  ◄────────────── stream result ◄───────────────────────────────────────┘
```

- Use `diff` when the point is what changes and the surrounding shape already exists. Match the diff shape to the topic.

For a component change:

```diff
 <SessionPage>
   useSessionEvents()
   <SessionToolbar>
+    <RunSkillButton />
   <SessionTimeline>
+    <SkillResultCard />
```

For a file-layout change:

```diff
 src/
 ├── commands/
+│   └── show-me.ts       # expands the slash command
 ├── sessions/
-└── transport.ts
+└── transport/
+    ├── client.ts
+    └── stream.ts
```

For a call-tree or call-stack change:

```diff
 submitForm
   createSession
     persistPrompt
+    expandSkillMention
     launchAgent
-  navigateToSession
+  navigateToSession
+    subscribeToEvents
```

For a state or control-flow change:

```diff
 on(save)
-  write content
+  if content is unchanged
+    return cached result
+  write new content
+  invalidate cache
```

- Show the whole block when most of it is new, when omitted context would hide ownership or order, or when the user needs a copyable target shape:

```ts
function expandSkill(command: string): string {
  const skillName = command.slice(1)
  return `use the ${skillName} skill`
}
```

Use screenshots or video only when the point is actual rendered behavior that a text diagram would misrepresent. When referencing editable source files, provide a copyable absolute path with line numbers (e.g. `` `/abs/path/to/file.ts:42` ``) rather than custom URI schemes such as `agents-in-the-cloud://`, which Vibe's Markdown renderer strips.

## Guidance

Place each visual next to the short text it supports. Keep only the calls, files, props, states, and boundaries needed to answer the user's current question or resolve the current discussion point.

You may use one format or several; it is unlikely you need all of them. Do not overwhelm the user.

<!-- Adapted for AgentsInTheCloud from HumanLayer's show-me skill: https://github.com/humanlayer/skills/tree/main/plugins/show-me -->
