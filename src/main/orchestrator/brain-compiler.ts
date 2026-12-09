import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'fs';
import { join, resolve, sep } from 'path';
import log from 'electron-log';
import { TaskPersistence, TaskItem } from './task-persistence';
import { MemoryStore } from './memory-store';

function sanitizeSessionId(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/^\.+/, '');
  return cleaned || 'session';
}

export class BrainCompiler {
  private readonly vaultDir: string;

  constructor(
    private readonly cwd: string,
    private readonly taskPersistence: TaskPersistence,
    private readonly memoryStore: MemoryStore
  ) {
    this.vaultDir = join(cwd, 'brain'); // The Grimoire/Obsidian vault folder
  }

  /**
   * Compiles the structured data (Tasks + Memory) into a Markdown wiki graph.
   * This is the "OpenBrain" hybrid approach: JSON database is the source of truth,
   * Markdown is the compiled, browsable view for the user/agents.
   */
  public compile(): void {
    log.info('[BrainCompiler] Starting compilation of the hybrid brain graph...');

    // 1. Ensure vault directory exists
    if (!existsSync(this.vaultDir)) {
      mkdirSync(this.vaultDir, { recursive: true });
    }

    // 2. Prepare subdirectories
    const dirs = {
      tasks: join(this.vaultDir, 'Tasks'),
      memory: join(this.vaultDir, 'Memory'),
      sessions: join(this.vaultDir, 'Sessions')
    };

    for (const d of Object.values(dirs)) {
      if (!existsSync(d)) mkdirSync(d, { recursive: true });
    }

    // 3. Compile Tasks (Symphony / Issue tracking style)
    const taskFiles = this.getTaskFiles();
    const activeTasks: TaskItem[] = [];
    const completedTasks: TaskItem[] = [];
    const resolvedTasksDir = resolve(dirs.tasks);

    for (const sessionId in taskFiles) {
      const tasks = taskFiles[sessionId];
      const safeSessionId = sanitizeSessionId(sessionId);
      const targetPath = resolve(dirs.tasks, `${safeSessionId}.md`);
      if (!targetPath.startsWith(resolvedTasksDir + sep)) {
        log.warn(`[BrainCompiler] Refused unsafe task output path for sessionId: ${sessionId}`);
        continue;
      }

      let sessionMd = `---
type: session_tasks
session_id: ${safeSessionId}
compiled_at: ${new Date().toISOString()}
---
# 📋 Session Tasks: ${safeSessionId}\n\n`;

      if (tasks.length > 0) {
        sessionMd += `\`\`\`mermaid
pie title Task Distribution
    "Completed" : ${tasks.filter(t => t.status === 'completed').length}
    "Active" : ${tasks.filter(t => t.status !== 'completed').length}
\`\`\`\n\n`;
      }

      for (const t of tasks) {
        const marker = t.status === 'completed' ? 'x' : (t.status === 'in_progress' ? '>' : ' ');
        const statusEmoji = t.status === 'completed' ? '✅' : (t.status === 'in_progress' ? '🚧' : '⏳');
        sessionMd += `- [${marker}] **${t.id}** ${statusEmoji}: ${t.content}\n`;
        
        if (t.status === 'completed') completedTasks.push(t);
        else activeTasks.push(t);
      }

      writeFileSync(targetPath, sessionMd, 'utf-8');
    }

    // Write Master Task Index
    let taskIndexMd = `---
type: task_index
---
# 🎼 Symphony Issue Tracker\n\n`;

    taskIndexMd += `> [!IMPORTANT]\n> This is the central ledger of all agentic goals and system objectives.\n\n`;

    taskIndexMd += `## 🚀 Active Goals\n`;
    if (activeTasks.length === 0) taskIndexMd += `*No active tasks. Agent is idling or waiting for input.*\n`;
    for (const t of activeTasks) {
      taskIndexMd += `- [ ] **${t.content}** \`ID: ${t.id}\`\n`;
    }

    taskIndexMd += `\n## 💎 Completed Objectives\n`;
    if (completedTasks.length === 0) taskIndexMd += `*No tasks completed yet.*\n`;
    for (const t of completedTasks) {
      taskIndexMd += `- [x] ~~${t.content}~~ \`ID: ${t.id}\`\n`;
    }
    writeFileSync(join(dirs.tasks, '000_Task_Index.md'), taskIndexMd, 'utf-8');

    // 4. Compile Memory (Karpathy Wiki style)
    const memories = this.memoryStore.list();
    const prefs = memories.filter(m => m.type === 'user_preference' || m.type === 'preference');
    const summaries = memories.filter(m => m.type === 'session_summary');
    const facts = memories.filter(m => m.type !== 'user_preference' && m.type !== 'preference' && m.type !== 'session_summary');

    let prefsMd = `# ⚙️ User Preferences & Protocols\n\n`;
    prefsMd += `> [!SETTINGS] Core behavioral constraints and learned preferences.\n\n`;
    for (const p of prefs) {
      prefsMd += `- ${p.content} *(Relevance: ${p.relevanceScore})*\n`;
    }
    writeFileSync(join(dirs.memory, 'Preferences.md'), prefsMd, 'utf-8');

    let factsMd = `# 📚 Core Knowledge Base\n\n`;
    for (const f of facts) {
      factsMd += `> [!NOTE] ${f.id}\n`;
      factsMd += `> **Type:** ${f.type}\n`;
      factsMd += `> **Extracted Findings:**\n`;
      factsMd += `> ${f.content.replace(/\n/g, '\n> ')}\n\n`;
    }
    writeFileSync(join(dirs.memory, 'Facts.md'), factsMd, 'utf-8');

    let sessionsMd = `# 📜 Session Chronicles\n\n`;
    for (const s of summaries) {
      sessionsMd += `### 🗓️ Session ${s.sourceSessionId || s.id}\n`;
      sessionsMd += `> [!ABSTRACT] Summary\n`;
      sessionsMd += `> ${s.content.replace(/\n/g, '\n> ')}\n\n`;
    }
    writeFileSync(join(dirs.sessions, 'Session_Summaries.md'), sessionsMd, 'utf-8');

    // 5. Compile Main Dashboard
    const dashboardMd = `---
type: dashboard
---
# 🌐 OpenBrain Dashboard\n\n` +
      `> [!INFO]\n` +
      `> **Source of Truth:** OpenBrain SQL/JSON backend\n` +
      `> **Interface:** Karpathy-style Synthetic Wiki\n\n` +
      `## 🗺️ Navigation\n\n` +
      `| Category | Link | Stats |\n` +
      `| :--- | :--- | :--- |\n` +
      `| 🎯 **Symphony Tasks** | [[Tasks/000_Task_Index\\|Active Goals]] | \`${activeTasks.length} active\` |\n` +
      `| ⚙️ **Protocols** | [[Memory/Preferences\\|Preferences]] | \`${prefs.length} records\` |\n` +
      `| 📚 **Knowledge** | [[Memory/Facts\\|Extracted Knowledge]] | \`${facts.length} facts\` |\n` +
      `| 📜 **Chronicles** | [[Sessions/Session_Summaries\\|Session History]] | \`${summaries.length} logs\` |\n\n` +
      `## 🔄 Synchronization\n\n` +
      `\`\`\`mermaid
graph LR
    DB[(OpenBrain DB)] -->|Compile| Wiki[Markdown Vault]
    Wiki -->|View| User[Grimoire / Obsidian]
    Wiki -->|Index| Agent[Vibe Orchestrator]
\`\`\`\n\n` +
      `> [!TIP]\n` +
      `> Do not edit this wiki directly. It is re-compiled automatically whenever the agent learns or tasks are updated to ensure **Zero Knowledge Drift**.`;

    writeFileSync(join(this.vaultDir, 'Index.md'), dashboardMd, 'utf-8');
    log.info('[BrainCompiler] Compilation complete.');
  }

  private getTaskFiles(): Record<string, TaskItem[]> {
    // TaskPersistence stores tasks in cwd/.vibe/tasks/
    const taskDir = join(this.cwd, '.vibe', 'tasks');
    const result: Record<string, TaskItem[]> = {};
    if (!existsSync(taskDir)) return result;

    const files = readdirSync(taskDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
      try {
        const raw = readFileSync(join(taskDir, file), 'utf-8');
        const contents = JSON.parse(raw) as { sessionId?: string; tasks?: TaskItem[] };
        if (contents && Array.isArray(contents.tasks)) {
          const id = sanitizeSessionId(contents.sessionId || file.replace(/\.json$/, ''));
          result[id] = contents.tasks;
        }
      } catch {
        // Skip invalid files
      }
    }
    return result;
  }
}
