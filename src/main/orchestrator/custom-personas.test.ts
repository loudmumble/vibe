/**
 * Tests for custom-personas.ts — ID auto-prefixing, validation, CRUD
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  addCustomPersona,
  listCustomPersonas,
  getCustomPersona,
  deleteCustomPersona,
  personaToAgentDefinition,
} from './custom-personas';
import type { CustomPersonaConfig } from './custom-personas';

// The personas file lives at ~/.vibe/custom-personas.json
// We'll use real file operations but clean up after
const CONFIG_DIR = path.join(os.homedir(), '.vibe');
const PERSONAS_FILE = path.join(CONFIG_DIR, 'custom-personas.json');

let backupData: string | null = null;

beforeEach(() => {
  // Backup existing personas file if it exists
  try {
    backupData = fs.readFileSync(PERSONAS_FILE, 'utf-8');
  } catch {
    backupData = null;
  }
});

afterEach(() => {
  // Restore backup
  if (backupData !== null) {
    fs.writeFileSync(PERSONAS_FILE, backupData, 'utf-8');
  } else {
    try { fs.unlinkSync(PERSONAS_FILE); } catch { /* ok */ }
  }
});

function makeTestPersona(id = 'test-persona'): CustomPersonaConfig {
  return {
    id,
    name: 'Test Persona',
    description: 'A test persona for unit tests',
    systemPrompt: 'You are a test agent.',
    color: '#FF0000',
    temperature: 0.5,
    topP: 0.9,
    maxIterations: 10,
    tools: [],
    thinkingBudget: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// ─── ID Auto-Prefixing ─────────────────────────────────────────────────────

describe('Custom persona ID auto-prefixing', () => {
  it('should auto-prefix IDs without "custom-" prefix', () => {
    const result = addCustomPersona(makeTestPersona('my-agent'));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.persona.id).toBe('custom-my-agent');
    }
    // Cleanup
    deleteCustomPersona('custom-my-agent');
  });

  it('should not double-prefix IDs that already have "custom-"', () => {
    const result = addCustomPersona(makeTestPersona('custom-my-agent'));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.persona.id).toBe('custom-my-agent');
      expect(result.persona.id).not.toBe('custom-custom-my-agent');
    }
    deleteCustomPersona('custom-my-agent');
  });
});

// ─── Validation ─────────────────────────────────────────────────────────────

describe('Custom persona validation', () => {
  it('should reject empty name', () => {
    const config = makeTestPersona();
    config.name = '';
    const result = addCustomPersona(config);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.some(e => e.includes('name'))).toBe(true);
    }
  });

  it('should reject invalid temperature', () => {
    const config = makeTestPersona();
    config.temperature = 5.0;
    const result = addCustomPersona(config);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.some(e => e.includes('temperature'))).toBe(true);
    }
  });

  it('should reject reserved built-in agent IDs', () => {
    const config = makeTestPersona('build');
    const result = addCustomPersona(config);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.some(e => e.includes('reserved'))).toBe(true);
    }
  });
});

// ─── personaToAgentDefinition ───────────────────────────────────────────────

describe('personaToAgentDefinition', () => {
  it('should convert config to AgentDefinition', () => {
    const config = makeTestPersona('custom-test');
    const def = personaToAgentDefinition(config);
    expect(def.id).toBe('custom-test');
    expect(def.name).toBe('Test Persona');
    expect(def.mode).toBe('primary');
    expect(def.framework).toBe('Native');
    expect(def.temperature).toBe(0.5);
  });

  it('should use default tools when config tools is empty', () => {
    const config = makeTestPersona('custom-test');
    config.tools = [];
    const def = personaToAgentDefinition(config);
    expect(def.tools.length).toBeGreaterThan(0);
  });
});
