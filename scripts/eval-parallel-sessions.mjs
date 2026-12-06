#!/usr/bin/env node
/**
 * scripts/eval-parallel-sessions.mjs — CLI runner for Vibe's Parallel
 * Multi-Session Concurrency, Worktree Isolation & Local-GPU VRAM Safety Evals.
 *
 * Usage:
 *   npm run eval:parallel
 *   npm run eval:parallel -- --json
 *   npm run eval:parallel -- --out ./parallel-scorecard.json
 */

import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const wantJson = args.includes('--json');
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;

const evalPath = path.resolve(process.cwd(), 'dist/main/orchestrator/evals/parallel-sessions-eval.js');
if (!fs.existsSync(evalPath)) {
  console.error('Missing compiled eval runner at dist/main/orchestrator/evals/parallel-sessions-eval.js.');
  console.error('Run `npm run build:main` first.');
  process.exit(1);
}

const { runParallelSessionsEval, formatParallelEvalMarkdown } = require(evalPath);
const scorecard = await runParallelSessionsEval();

if (outPath) {
  fs.writeFileSync(path.resolve(outPath), JSON.stringify(scorecard, null, 2) + '\n', 'utf-8');
  console.error(`Wrote parallel eval scorecard JSON to ${path.resolve(outPath)}`);
}

if (wantJson) {
  console.log(JSON.stringify(scorecard, null, 2));
} else {
  console.log(formatParallelEvalMarkdown(scorecard));
}

if (scorecard.passedChecks < scorecard.totalChecks) {
  process.exit(1);
}
