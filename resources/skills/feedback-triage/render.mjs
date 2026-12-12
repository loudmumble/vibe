#!/usr/bin/env node
/**
 * Zero-dependency Node.js renderer for feedback-triage report.json -> report.html & report.md.
 * Adapted for Vibe from lucasmeijer/AgentsInTheCloud (MIT License).
 *
 * Usage: node render.mjs <path/to/report.json>
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const reportPath = process.argv[2];
if (!reportPath) {
  console.error('Usage: node render.mjs <path/to/report.json>');
  process.exit(1);
}

const resolvedReportPath = resolve(reportPath);
const baseDir = dirname(resolvedReportPath);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const report = JSON.parse(readFileSync(resolvedReportPath, 'utf8'));

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderInlineMd(text) {
  let out = esc(text);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" rel="noopener noreferrer">$1</a>');
  return out;
}

function renderSimpleMd(mdText) {
  const lines = String(mdText ?? '').split(/\r?\n/);
  const blocks = [];
  let inCode = false;
  let codeBuf = [];
  let listBuf = [];

  const flushList = () => {
    if (listBuf.length > 0) {
      blocks.push(`<ul>${listBuf.map((li) => `<li>${renderInlineMd(li)}</li>`).join('')}</ul>`);
      listBuf = [];
    }
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flushList();
      if (inCode) {
        blocks.push(`<pre><code>${esc(codeBuf.join('\n'))}</code></pre>`);
        codeBuf = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    const listMatch = /^\s*[-*]\s+(.*)$/.exec(line);
    if (listMatch) {
      listBuf.push(listMatch[1]);
      continue;
    }
    flushList();
    if (!line.trim()) continue;
    if (line.startsWith('### ')) {
      blocks.push(`<h3>${renderInlineMd(line.slice(4))}</h3>`);
    } else if (line.startsWith('## ')) {
      blocks.push(`<h2>${renderInlineMd(line.slice(3))}</h2>`);
    } else {
      blocks.push(`<p>${renderInlineMd(line)}</p>`);
    }
  }
  flushList();
  if (inCode && codeBuf.length > 0) {
    blocks.push(`<pre><code>${esc(codeBuf.join('\n'))}</code></pre>`);
  }
  return blocks.join('\n');
}

function getBranchDiff(branch, diffPaths) {
  if (!branch || !/^[a-zA-Z0-9._/-]+$/.test(branch)) return '';
  try {
    const args = ['diff', `origin/main...${branch}`];
    if (Array.isArray(diffPaths) && diffPaths.length > 0) {
      args.push('--', ...diffPaths);
    }
    return execFileSync('git', args, { cwd: baseDir, encoding: 'utf8', maxBuffer: 512 * 1024 });
  } catch {
    return '';
  }
}

const cssPath = join(scriptDir, 'template.css');
const baseCss = existsSync(cssPath) ? readFileSync(cssPath, 'utf8') : '';

const classification = report.classification ?? { type: 'unknown' };
const claims = Array.isArray(report.claims) ? report.claims : [];
const experiments = Array.isArray(report.experiments) ? report.experiments : [];
const replies = Array.isArray(report.replies) ? report.replies : [];
const openQuestions = Array.isArray(report.openQuestions) ? report.openQuestions : [];

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
<title>Feedback Triage — ${esc(report.source?.label ?? 'Report')}</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, -apple-system, sans-serif; background: #1e1e2e; color: #cdd6f4; max-width: 960px; margin: 0 auto; padding: 24px; line-height: 1.55; }
  h1, h2, h3 { color: #cba6f7; margin-top: 1.4em; }
  a { color: #89b4fa; }
  code { background: #313244; padding: 2px 5px; border-radius: 4px; font-size: 0.9em; }
  pre { background: #11111b; padding: 12px; border-radius: 8px; overflow-x: auto; border: 1px solid #313244; }
  .card { background: #181825; border: 1px solid #313244; border-radius: 10px; padding: 14px 16px; margin: 12px 0; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #313244; color: #cdd6f4; margin-right: 6px; }
  .badge-true, .badge-high { background: rgba(166, 227, 161, 0.2); color: #a6e3a1; }
  .badge-false { background: rgba(243, 139, 168, 0.2); color: #f38ba8; }
  .badge-partly, .badge-medium { background: rgba(249, 226, 175, 0.2); color: #f9e2af; }
  details { background: #181825; border: 1px solid #313244; border-radius: 8px; padding: 10px 14px; margin: 8px 0; }
  summary { cursor: pointer; font-weight: 600; color: #89dceb; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #313244; vertical-align: top; }
  ${baseCss}
</style>
</head>
<body>
  <h1>Feedback Triage: ${esc(report.source?.label ?? 'Untitled')}</h1>
  <div class="card">
    <div>
      <span class="badge">${esc(classification.type)}</span>
      ${classification.reproduced !== undefined ? `<span class="badge">${classification.reproduced ? 'reproduced' : 'not reproduced'}</span>` : ''}
      ${report.recommendation?.confidence ? `<span class="badge badge-${esc(report.recommendation.confidence)}">confidence: ${esc(report.recommendation.confidence)}</span>` : ''}
      ${report.source?.url ? `<a href="${esc(report.source.url)}" rel="noopener noreferrer">${esc(report.source.url)}</a>` : ''}
    </div>
    <p><strong>Reporter:</strong> ${esc(report.reporter?.name ?? 'Unknown')}</p>
    <p><strong>Goal:</strong> ${esc(report.goal ?? '')}</p>
    ${report.proposal ? `<p><strong>Reporter Proposal:</strong> ${esc(report.proposal)}</p>` : ''}
    ${report.recommendation ? `<div><strong>Recommendation:</strong> ${esc(report.recommendation.action)} ${renderSimpleMd(report.recommendation.why)}</div>` : ''}
  </div>

  ${claims.length > 0 ? `
  <h2>Verified Claims</h2>
  <table>
    <thead><tr><th>Claim</th><th>Verdict</th><th>Evidence</th></tr></thead>
    <tbody>
      ${claims.map((c) => `<tr><td>${esc(c.claim)}</td><td><span class="badge badge-${esc(c.verdict)}">${esc(c.verdict)}</span></td><td>${renderSimpleMd(c.evidence)}</td></tr>`).join('')}
    </tbody>
  </table>` : ''}

  ${experiments.length > 0 ? `
  <h2>Experiments &amp; Prototypes</h2>
  ${experiments.map((exp) => {
    const diff = getBranchDiff(exp.branch, exp.diffPaths);
    return `<details>
      <summary>${esc(exp.title)} — <code>${esc(exp.branch)}</code> (${esc(exp.confidence)})</summary>
      ${renderSimpleMd(exp.body)}
      ${diff ? `<pre><code>${esc(diff.slice(0, 60000))}</code></pre>` : ''}
    </details>`;
  }).join('')}` : ''}

  ${openQuestions.length > 0 ? `
  <h2>Open Questions</h2>
  ${openQuestions.map((q) => `<div class="card"><strong>${esc(q.question)}</strong>${renderSimpleMd(q.recommendation)}</div>`).join('')}` : ''}

  ${replies.length > 0 ? `
  <h2>Draft Replies</h2>
  ${replies.map((r) => `<details><summary>${esc(r.decision)}</summary>${renderSimpleMd(r.text)}</details>`).join('')}` : ''}

  ${report.notes ? `<h2>Investigation Notes</h2><details><summary>Show notes</summary>${renderSimpleMd(report.notes)}</details>` : ''}
  ${report.unverified ? `<h2>Unverified</h2><p>${esc(report.unverified)}</p>` : ''}
</body>
</html>
`;

const mdLines = [
  `# Feedback Triage: ${report.source?.label ?? 'Untitled'}`,
  '',
  `- **Source:** ${report.source?.url ?? '(none)'}`,
  `- **Reporter:** ${report.reporter?.name ?? 'Unknown'}`,
  `- **Classification:** ${classification.type}`,
  `- **Goal:** ${report.goal ?? ''}`,
  report.recommendation ? `- **Recommendation (${report.recommendation.confidence}):** ${report.recommendation.action} — ${report.recommendation.why}` : '',
  '',
  ...(claims.length > 0 ? ['## Verified Claims', '', ...claims.map((c) => `- **[${c.verdict}]** ${c.claim} — ${c.evidence}`), ''] : []),
  ...(experiments.length > 0 ? ['## Experiments', '', ...experiments.map((e) => `### ${e.title} (\`${e.branch}\`, confidence: ${e.confidence})\n\n${e.body}`), ''] : []),
  ...(replies.length > 0 ? ['## Draft Replies', '', ...replies.map((r) => `### ${r.decision}\n\n${r.text}`), ''] : []),
].filter((l) => l !== undefined);

const outHtml = join(baseDir, 'report.html');
const outMd = join(baseDir, 'report.md');
writeFileSync(outHtml, html, 'utf8');
writeFileSync(outMd, mdLines.join('\n'), 'utf8');
console.log(`Wrote ${outHtml} and ${outMd}`);
