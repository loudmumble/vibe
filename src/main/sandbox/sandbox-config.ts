/**
 * Persistent sandbox configuration stored in ~/.vibe/sandbox.json (mode 0o600).
 * Kept free of Electron imports so main, CLI, and tool-runner processes share the same config.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertUserOwnedConfig, writeUserConfigAtomic } from '../security/config-trust';

export type SandboxBackendKind = 'auto' | 'bwrap' | 'podman' | 'docker' | 'vibe-agent' | 'host';

export interface SandboxConfig {
  backend: SandboxBackendKind;
  allowNetworkInAgent: boolean;
  containerImage: string;
}

const VALID_BACKENDS: ReadonlySet<SandboxBackendKind> = new Set([
  'auto',
  'bwrap',
  'podman',
  'docker',
  'vibe-agent',
  'host',
]);

const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  backend: 'auto',
  allowNetworkInAgent: true,
  containerImage: 'ubuntu:24.04',
};

function getSandboxConfigPath(): string {
  return path.join(os.homedir(), '.vibe', 'sandbox.json');
}

function normalizeSandboxConfig(raw: Partial<SandboxConfig> | null | undefined): SandboxConfig {
  const backend: SandboxBackendKind =
    raw && typeof raw.backend === 'string' && VALID_BACKENDS.has(raw.backend as SandboxBackendKind)
      ? (raw.backend as SandboxBackendKind)
      : DEFAULT_SANDBOX_CONFIG.backend;

  const allowNetworkInAgent: boolean =
    raw && typeof raw.allowNetworkInAgent === 'boolean'
      ? raw.allowNetworkInAgent
      : DEFAULT_SANDBOX_CONFIG.allowNetworkInAgent;

  const containerImage: string =
    raw && typeof raw.containerImage === 'string' && raw.containerImage.trim().length > 0
      ? raw.containerImage.trim()
      : DEFAULT_SANDBOX_CONFIG.containerImage;

  return {
    backend,
    allowNetworkInAgent,
    containerImage,
  };
}

let cachedSandboxConfig: {
  path: string;
  dirKey: string;
  fileKey: string;
  config: SandboxConfig;
} | null = null;

function formatStat(st: fs.Stats): string {
  return `${st.dev}:${st.ino}:${st.mode}:${st.uid}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function statSignature(targetPath: string): string {
  try {
    const st = fs.lstatSync(targetPath);
    const base = formatStat(st);
    if (st.isSymbolicLink()) {
      let linkTarget = '';
      try {
        linkTarget = fs.readlinkSync(targetPath);
      } catch {
        linkTarget = '?';
      }
      try {
        const realPath = fs.realpathSync(targetPath);
        const tst = fs.statSync(realPath);
        const parentDir = path.dirname(realPath);
        let parentSig = 'parent:missing';
        try {
          const pLst = fs.lstatSync(parentDir);
          const pSt = pLst.isSymbolicLink() ? fs.statSync(parentDir) : pLst;
          parentSig = `parent:${formatStat(pLst)}/${formatStat(pSt)}`;
        } catch {
          // Keep parent:missing
        }
        return `${base}->${linkTarget}|real:${realPath}:${formatStat(tst)}|${parentSig}`;
      } catch {
        return `${base}->${linkTarget}:dangling`;
      }
    }
    return base;
  } catch {
    return 'missing';
  }
}

export function invalidateSandboxConfigCache(): void {
  cachedSandboxConfig = null;
}

export function getSandboxConfig(): SandboxConfig {
  const configPath = getSandboxConfigPath();
  const dirKey = statSignature(path.dirname(configPath));
  const fileKey = statSignature(configPath);
  if (
    cachedSandboxConfig &&
    cachedSandboxConfig.path === configPath &&
    cachedSandboxConfig.dirKey === dirKey &&
    cachedSandboxConfig.fileKey === fileKey
  ) {
    return { ...cachedSandboxConfig.config };
  }

  const trust = assertUserOwnedConfig(configPath, {
    baseDir: path.dirname(configPath),
    allowMissing: true,
  });
  if (!trust.trusted) {
    console.warn(`[SandboxConfig] Refusing to load untrusted config ${configPath}: ${trust.reason}`);
    cachedSandboxConfig = null;
    return { ...DEFAULT_SANDBOX_CONFIG };
  }
  if (fileKey === 'missing') {
    const fallback = { ...DEFAULT_SANDBOX_CONFIG };
    cachedSandboxConfig = { path: configPath, dirKey, fileKey, config: fallback };
    return { ...fallback };
  }
  try {
    const content = fs.readFileSync(configPath, 'utf-8');
    const parsed = JSON.parse(content) as Partial<SandboxConfig>;
    const normalized = normalizeSandboxConfig(parsed);
    cachedSandboxConfig = { path: configPath, dirKey, fileKey, config: normalized };
    return { ...normalized };
  } catch {
    // Do NOT cache defaults when reading an existing config file failed, so a
    // transient read error cannot keep returning defaults after readability recovers.
    cachedSandboxConfig = null;
    return { ...DEFAULT_SANDBOX_CONFIG };
  }
}

export function setSandboxConfig(partial: Partial<SandboxConfig>): SandboxConfig {
  const current = getSandboxConfig();
  const next = normalizeSandboxConfig({ ...current, ...partial });
  const configPath = getSandboxConfigPath();

  writeUserConfigAtomic(configPath, JSON.stringify(next, null, 2) + '\n');
  // Invalidate cache rather than storing `next` under post-write signatures so
  // concurrent external edits cannot be masked by stale in-process policy.
  cachedSandboxConfig = null;

  return { ...next };
}
