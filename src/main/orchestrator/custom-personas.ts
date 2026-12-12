/**
 * Custom persona persistence and registration.
 *
 * Stores user-defined personas in ~/.vibe/custom-personas.json
 * and dynamically registers them as AgentDefinitions so they appear
 * alongside built-in agents throughout the orchestrator.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import log from 'electron-log';
import type { AgentDefinition, AgentId, ToolId, AgentPermissions } from './types';
import { DEFAULT_AGENT_MAX_ITERATIONS } from './iteration-limits';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CustomPersonaConfig {
  /** Unique lowercase kebab-case identifier */
  id: string;
  /** Display name */
  name: string;
  /** Short description */
  description: string;
  /** Full system prompt */
  systemPrompt: string;
  /** Agent color (hex) */
  color: string;
  /** Temperature (0.0–2.0) */
  temperature: number;
  /** Top-p (0.0–1.0) */
  topP: number;
  /** Max iterations per prompt */
  maxIterations: number;
  /** Preferred model (optional override) */
  defaultModel?: string;
  /** Tool IDs this persona can use */
  tools: string[];
  /** Thinking budget tokens (0 = no thinking) */
  thinkingBudget: number;
  /** Max output tokens (optional) */
  maxTokens?: number;
  /** Skill names to auto-load */
  skills?: string[];
  /** Created timestamp ISO */
  createdAt: string;
  /** Last modified timestamp ISO */
  updatedAt: string;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const CONFIG_DIR = path.join(os.homedir(), '.vibe');
const PERSONAS_FILE = path.join(CONFIG_DIR, 'custom-personas.json');

const DEFAULT_TOOLS: ToolId[] = [
  'read_file',
  'write_file',
  'edit_file',
  'bash',
  'search_code',
  'glob',
  'list_dir',
  'git_status',
  'git_diff',
  'git_log',
];

const DEFAULT_PERMISSIONS: AgentPermissions = {
  canRead: true,
  canWrite: true,
  canExecute: true,
  canSearch: true,
  canAnalyzeBinary: false,
  canGit: true,
  requireConfirmation: ['bash', 'write_file', 'edit_file', 'git_commit'],
  allowedTools: [],
  deniedTools: [],
};

// ─── Persistence ─────────────────────────────────────────────────────────────

function ensureConfigDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

interface StoredPersonaRecord extends CustomPersonaConfig {
  /** Persisted alongside a finite fallback maxIterations so older binaries don't run 0-step loops on downgrade. */
  unlimitedIterations?: boolean;
}

function readPersonasFile(): CustomPersonaConfig[] {
  try {
    if (!fs.existsSync(PERSONAS_FILE)) {
      return [];
    }
    const raw = fs.readFileSync(PERSONAS_FILE, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      log.warn('[CustomPersonas] File is not an array, resetting');
      return [];
    }
    // Validate each element has required fields
    const valid = (parsed as Array<Record<string, unknown>>).filter((item) => {
      return (
        typeof item === 'object' && item !== null &&
        typeof item.id === 'string' &&
        typeof item.name === 'string' &&
        typeof item.systemPrompt === 'string'
      );
    });
    if (valid.length < parsed.length) {
      log.warn(`[CustomPersonas] Filtered out ${parsed.length - valid.length} invalid persona entries`);
    }
    return (valid as unknown as StoredPersonaRecord[]).map((item) => {
      const { unlimitedIterations, ...rest } = item;
      if (unlimitedIterations === true) {
        return { ...rest, maxIterations: 0 };
      }
      return rest;
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error('[CustomPersonas] Failed to read personas file:', msg);
    return [];
  }
}

function writePersonasFile(personas: CustomPersonaConfig[]): void {
  ensureConfigDir();
  const serialized: StoredPersonaRecord[] = personas.map((p) =>
    p.maxIterations === 0
      ? { ...p, maxIterations: DEFAULT_AGENT_MAX_ITERATIONS, unlimitedIterations: true }
      : p,
  );
  fs.writeFileSync(PERSONAS_FILE, JSON.stringify(serialized, null, 2), 'utf-8');
}

// ─── Validation ──────────────────────────────────────────────────────────────

const ID_REGEX = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
const RESERVED_IDS = new Set<string>([
  'build', 'plan', 'security', 'explore', 'compaction', 'title',
  'sisyphus', 'atlas', 'prometheus', 'metis', 'momus',
  'oracle', 'junior', 'librarian', 'looker', 'tutor', 'manus', 'coder',
]);

function validatePersona(
  config: CustomPersonaConfig,
  existingIds: Set<string>,
  isUpdate: boolean,
): string[] {
  const errors: string[] = [];

  if (!config.id || config.id.length < 2 || config.id.length > 32) {
    errors.push('id must be 2-32 characters');
  } else if (!ID_REGEX.test(config.id)) {
    errors.push('id must be lowercase alphanumeric with hyphens, not start/end with hyphen');
  }

  if (RESERVED_IDS.has(config.id)) {
    errors.push(`id "${config.id}" is reserved for a built-in agent`);
  }

  if (!isUpdate && existingIds.has(config.id)) {
    errors.push(`id "${config.id}" already exists`);
  }

  if (!config.name || config.name.trim().length === 0) {
    errors.push('name is required');
  } else if (config.name.length > 64) {
    errors.push('name must be 64 characters or fewer');
  }

  if (!config.description || config.description.trim().length === 0) {
    errors.push('description is required');
  }

  if (!config.systemPrompt || config.systemPrompt.trim().length === 0) {
    errors.push('systemPrompt is required');
  }

  if (typeof config.temperature !== 'number' || config.temperature < 0 || config.temperature > 2) {
    errors.push('temperature must be a number between 0 and 2');
  }

  if (typeof config.topP !== 'number' || config.topP < 0 || config.topP > 1) {
    errors.push('topP must be a number between 0 and 1');
  }

  if (typeof config.maxIterations !== 'number' || !Number.isInteger(config.maxIterations) || config.maxIterations < 0) {
    errors.push('maxIterations must be a non-negative integer (0 = unlimited)');
  }

  return errors;
}

// ─── Conversion ──────────────────────────────────────────────────────────────

/**
 * Convert a CustomPersonaConfig into an AgentDefinition that the orchestrator
 * can use just like built-in agents.
 */
export function personaToAgentDefinition(config: CustomPersonaConfig): AgentDefinition {
  return {
    id: config.id as AgentId,
    name: config.name,
    description: config.description,
    mode: 'primary',
    framework: 'Native',
    systemPrompt: config.systemPrompt,
    tools: (config.tools.length > 0 ? config.tools : DEFAULT_TOOLS) as ToolId[],
    maxIterations: config.maxIterations,
    temperature: config.temperature,
    topP: config.topP,
    permissions: { ...DEFAULT_PERMISSIONS },
    color: config.color || '#6B7280',
    thinkingBudget: config.thinkingBudget ?? 0,
    maxTokens: config.maxTokens,
    defaultModel: config.defaultModel,
    skills: config.skills,
  };
}

// ─── CRUD API ────────────────────────────────────────────────────────────────

export function listCustomPersonas(): CustomPersonaConfig[] {
  return readPersonasFile();
}

export function getCustomPersona(id: string): CustomPersonaConfig | undefined {
  return readPersonasFile().find((p) => p.id === id);
}

export function addCustomPersona(
  config: CustomPersonaConfig,
): { success: true; persona: CustomPersonaConfig } | { success: false; errors: string[] } {
  const personas = readPersonasFile();
  const existingIds = new Set(personas.map((p) => p.id));

  const errors = validatePersona(config, existingIds, false);
  if (errors.length > 0) {
    return { success: false, errors };
  }

  // Auto-prefix with "custom-" to avoid collisions with built-in agent IDs.
  // The AgentId type allows `custom-${string}` — enforce it at save time.
  const prefixedId = config.id.startsWith('custom-') ? config.id : `custom-${config.id}`;

  const now = new Date().toISOString();
  const persona: CustomPersonaConfig = {
    ...config,
    id: prefixedId,
    createdAt: now,
    updatedAt: now,
  };

  personas.push(persona);
  writePersonasFile(personas);
  log.info(`[CustomPersonas] Created persona: ${persona.id}`);
  return { success: true, persona };
}

export function updateCustomPersona(
  id: string,
  updates: Partial<Omit<CustomPersonaConfig, 'id' | 'createdAt'>>,
): { success: true; persona: CustomPersonaConfig } | { success: false; errors: string[] } {
  const personas = readPersonasFile();
  const index = personas.findIndex((p) => p.id === id);

  if (index === -1) {
    return { success: false, errors: [`Persona "${id}" not found`] };
  }

  const updated: CustomPersonaConfig = {
    ...personas[index],
    ...updates,
    id, // id is immutable
    createdAt: personas[index].createdAt, // createdAt is immutable
    updatedAt: new Date().toISOString(),
  };

  const existingIds = new Set(personas.map((p) => p.id));
  const errors = validatePersona(updated, existingIds, true);
  if (errors.length > 0) {
    return { success: false, errors };
  }

  personas[index] = updated;
  writePersonasFile(personas);
  log.info(`[CustomPersonas] Updated persona: ${id}`);
  return { success: true, persona: updated };
}

export function deleteCustomPersona(
  id: string,
): { success: true } | { success: false; error: string } {
  const personas = readPersonasFile();
  const index = personas.findIndex((p) => p.id === id);

  if (index === -1) {
    return { success: false, error: `Persona "${id}" not found` };
  }

  personas.splice(index, 1);
  writePersonasFile(personas);
  log.info(`[CustomPersonas] Deleted persona: ${id}`);
  return { success: true };
}

/**
 * Get all custom personas as AgentDefinitions, ready to merge with built-in agents.
 */
export function getCustomAgentDefinitions(): AgentDefinition[] {
  return readPersonasFile().map(personaToAgentDefinition);
}
