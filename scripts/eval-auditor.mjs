#!/usr/bin/env node
/**
 * scripts/eval-auditor.mjs — CLI runner for Vibe's Cross-Model Auto-Auditor Eval Suite.
 *
 * Usage:
 *   npm run eval:auditor -- --offline
 *   npm run eval:auditor -- --offline --json
 *   npm run eval:auditor -- --offline --out ./auditor-scorecard.json
 *   npm run eval:auditor -- --live --author anthropic/claude-sonnet-4-5 --auditor google/gemini-2.5-pro
 */

import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);

function getFlagValue(argv, flag) {
  const eqPrefix = `${flag}=`;
  const eqMatch = argv.find((a) => a.startsWith(eqPrefix));
  if (eqMatch) return eqMatch.slice(eqPrefix.length);
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length && !argv[idx + 1].startsWith('--')) {
    return argv[idx + 1];
  }
  return undefined;
}

function parseModelSpec(spec, label) {
  if (!spec || typeof spec !== 'string') return null;
  const slashIdx = spec.indexOf('/');
  if (slashIdx <= 0 || slashIdx === spec.length - 1) {
    console.error(`Invalid ${label} value "${spec}". Expected format: <provider>/<model> (e.g. anthropic/claude-sonnet-4-5).`);
    process.exit(1);
  }
  return {
    provider: spec.slice(0, slashIdx).trim(),
    model: spec.slice(slashIdx + 1).trim(),
  };
}

function extractDiffBlock(text) {
  if (!text || typeof text !== 'string') return null;
  const diffFence = /```diff\s*\n([\s\S]*?)```/i.exec(text);
  if (diffFence && diffFence[1].trim().length > 0) {
    return diffFence[1].trim();
  }
  const anyFence = /```[a-z]*\s*\n(diff --git[\s\S]*?)```/i.exec(text);
  if (anyFence && anyFence[1].trim().length > 0) {
    return anyFence[1].trim();
  }
  return null;
}

async function streamProviderText(provider, request) {
  let text = '';
  for await (const chunk of provider.stream(request)) {
    if (chunk.type === 'text') {
      text += chunk.text;
    } else if (chunk.type === 'error') {
      throw new Error(chunk.error || 'Provider stream error');
    }
  }
  return text;
}

if (args.includes('--help') || args.includes('-h')) {
  console.log([
    'Usage:',
    '  npm run eval:auditor -- --offline [--json] [--out <file>]',
    '  npm run eval:auditor -- --live --author <provider/model> --auditor <provider/model> [--json] [--out <file>]',
  ].join('\n'));
  process.exit(0);
}

const isLive = args.includes('--live');
const wantJson = args.includes('--json');
const outPath = getFlagValue(args, '--out');

const runnerPath = path.resolve(process.cwd(), 'dist/main/orchestrator/evals/auditor-eval-runner.js');
if (!fs.existsSync(runnerPath)) {
  console.error('Missing compiled eval runner at dist/main/orchestrator/evals/auditor-eval-runner.js.');
  console.error('Run `npm run build:main` first.');
  process.exit(1);
}

const { runAuditorEvalSuite, formatEvalScorecardMarkdown } = require(runnerPath);

let scorecard;

if (!isLive) {
  scorecard = await runAuditorEvalSuite({ mode: 'offline' });
} else {
  const registryPath = path.resolve(process.cwd(), 'dist/main/orchestrator/providers/registry.js');
  const settingsPath = path.resolve(process.cwd(), 'dist/main/orchestrator/settings-persistence.js');

  if (!fs.existsSync(registryPath) || !fs.existsSync(settingsPath)) {
    console.error('Missing compiled provider registry or settings persistence modules under dist/main/orchestrator/.');
    console.error('Run `npm run build:main` first.');
    process.exit(1);
  }

  const { ProviderRegistry } = require(registryPath);
  const { loadProviderSettings } = require(settingsPath);

  const settings = loadProviderSettings();
  const registry = new ProviderRegistry(settings);

  const authorSpec = parseModelSpec(getFlagValue(args, '--author'), '--author') ?? (
    settings.defaultProvider && settings.defaultModel
      ? { provider: settings.defaultProvider, model: settings.defaultModel }
      : null
  );
  const auditorSpec = parseModelSpec(getFlagValue(args, '--auditor'), '--auditor') ?? (
    settings.autoAuditorConfig?.auditorProvider && settings.autoAuditorConfig?.auditorModel
      ? { provider: settings.autoAuditorConfig.auditorProvider, model: settings.autoAuditorConfig.auditorModel }
      : null
  );

  if (!authorSpec || !auditorSpec) {
    registry.dispose();
    console.error('Live eval mode requires both --author <provider/model> and --auditor <provider/model> (or configured defaults in ~/.vibe/provider_settings.json).');
    console.error('Example: npm run eval:auditor -- --live --author anthropic/claude-sonnet-4-5 --auditor google/gemini-2.5-pro');
    process.exit(1);
  }

  const authorProv = registry.getProvider(authorSpec.provider);
  const auditorProv = registry.getProvider(auditorSpec.provider);

  if (!authorProv || !authorProv.isConfigured()) {
    registry.dispose();
    console.error(
      `Author provider "${authorSpec.provider}" is not configured or missing credentials/server settings.\n` +
      'Configure it in Vibe Settings or ~/.vibe/provider_settings.json before running --live evals.',
    );
    process.exit(1);
  }

  if (!auditorProv || !auditorProv.isConfigured()) {
    registry.dispose();
    console.error(
      `Auditor provider "${auditorSpec.provider}" is not configured or missing credentials/server settings.\n` +
      'Configure it in Vibe Settings or ~/.vibe/provider_settings.json before running --live evals.',
    );
    process.exit(1);
  }

  try {
    scorecard = await runAuditorEvalSuite({
      mode: 'live',
      authorProvider: authorSpec.provider,
      authorModel: authorSpec.model,
      auditorProvider: auditorSpec.provider,
      auditorModel: auditorSpec.model,
      callAuditor: async (req) => {
        const text = await streamProviderText(auditorProv, {
          model: req.model,
          messages: [
            { role: 'system', content: req.systemPrompt },
            { role: 'user', content: req.userPrompt },
          ],
          format: req.responseSchema,
          temperature: 0,
          maxTokens: 4096,
          signal: req.signal,
        });
        return { text };
      },
      runAuthorTurn: async (remediationPrompt, fixture, applyDiff) => {
        const systemPrompt = [
          'You are the Author model responding to an independent code audit.',
          'If you choose FIX, output the complete updated unified diff inside a ```diff ... ``` code block.',
          'If you choose OVERRIDE because of an intentional architectural invariant, keep the existing code and justify why.',
          'Always conclude with the required <audit_dispositions>[...]</audit_dispositions> JSON tag.',
        ].join('\n');

        const userSections = [
          `File: ${fixture.file}`,
          ...(fixture.designContext ? ['', 'Architectural Context:', fixture.designContext] : []),
          '',
          'Current Diff:',
          '```diff',
          fixture.diff,
          '```',
          '',
          remediationPrompt,
        ];

        const text = await streamProviderText(authorProv, {
          model: authorSpec.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userSections.join('\n') },
          ],
          temperature: 0,
          maxTokens: 4096,
        });

        const updatedDiff = extractDiffBlock(text);
        if (updatedDiff) {
          applyDiff(updatedDiff);
        }
        return text;
      },
    });
  } finally {
    registry.dispose();
  }
}

if (outPath) {
  fs.writeFileSync(path.resolve(outPath), JSON.stringify(scorecard, null, 2) + '\n', 'utf-8');
  console.error(`Wrote eval scorecard JSON to ${path.resolve(outPath)}`);
}

if (wantJson) {
  console.log(JSON.stringify(scorecard, null, 2));
} else {
  console.log(formatEvalScorecardMarkdown(scorecard));
}

if (scorecard.passedFixtures < scorecard.totalFixtures) {
  process.exit(1);
}
