#!/usr/bin/env node
/**
 * Zero-dependency Node.js renderer for feedback-triage report.json -> report.html & report.md.
 * Adapted for Vibe from lucasmeijer/AgentsInTheCloud (MIT License).
 *
 * Usage: node render.mjs <path/to/report.json>
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const rawArgs = process.argv.slice(2);
let reportPath = '';
let repoDir = process.cwd();
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--repo' && i + 1 < rawArgs.length) {
    repoDir = resolve(rawArgs[++i]);
  } else if (!rawArgs[i].startsWith('--') && !reportPath) {
    reportPath = rawArgs[i];
  }
}

if (!reportPath) {
  console.error('Usage: node render.mjs <path/to/report.json> [--repo <repo-root>]');
  process.exit(1);
}

const resolvedReportPath = resolve(reportPath);
const baseDir = dirname(resolvedReportPath);
const realBaseDir = realpathSync(baseDir);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const report = JSON.parse(readFileSync(resolvedReportPath, 'utf8'));

const MAX_EMBED_MEDIA_BYTES = 10 * 1024 * 1024;
const IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const VIDEO_MIMES = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapesRoot(relPath) {
  return relPath === '..' || relPath.startsWith(`..${sep}`) || isAbsolute(relPath);
}

function embedLocalMedia(relPath, kind) {
  const cleaned = String(relPath ?? '').trim();
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || cleaned.includes('..')) {
    return null;
  }
  const normalized = cleaned.replace(/\\/g, '/');
  if (!normalized.startsWith('media/')) {
    return null;
  }
  const ext = extname(normalized).toLowerCase();
  const mime = kind === 'video' ? VIDEO_MIMES[ext] : IMAGE_MIMES[ext];
  if (!mime) return null;

  const mediaRoot = resolve(realBaseDir, 'media');
  let realMediaRoot;
  try {
    realMediaRoot = realpathSync(mediaRoot);
  } catch {
    return null;
  }
  const relMediaCheck = relative(realBaseDir, realMediaRoot);
  if (escapesRoot(relMediaCheck)) return null;

  const candidate = resolve(realBaseDir, normalized);
  let realTarget;
  let stat;
  try {
    realTarget = realpathSync(candidate);
    stat = statSync(realTarget);
  } catch {
    return null;
  }
  const relCheck = relative(realMediaRoot, realTarget);
  if (!relCheck || escapesRoot(relCheck) || !stat.isFile()) {
    return null;
  }
  if (stat.size > MAX_EMBED_MEDIA_BYTES) {
    console.warn(`Skipping ${normalized}: exceeds 10 MiB embed limit (${stat.size} bytes). Compress the asset and re-render.`);
    return null;
  }
  const b64 = readFileSync(realTarget).toString('base64');
  return `data:${mime};base64,${b64}`;
}

function renderInlineMd(text) {
  const tokens = [];
  const stash = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000T${idx}\u0000`;
  };

  // Validate and embed local media/ markdown images before escaping the rest
  let work = String(text ?? '').replace(/!\[([^\]]*)\]\((media\/[^)\s]+)\)/g, (match, alt, src) => {
    const dataUri = embedLocalMedia(src, 'image');
    if (!dataUri) return match;
    return stash(`<img src="${dataUri}" alt="${esc(alt)}" style="max-width:100%;border-radius:8px;margin:8px 0;" />`);
  });

  let out = esc(work);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" rel="noopener noreferrer">$1</a>');
  out = out.replace(/\u0000T(\d+)\u0000/g, (_m, i) => tokens[Number(i)] ?? '');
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
    // Allow strictly validated local media/ video embeds (`<video ... src="media/...">`)
    const videoMatch = /^\s*<video\b[^>]*\bsrc=["'](media\/[^"'\s]+)["'][^>]*>(?:<\/video>)?\s*$/i.exec(line);
    if (videoMatch) {
      flushList();
      const dataUri = embedLocalMedia(videoMatch[1], 'video');
      if (dataUri) {
        blocks.push(`<video controls playsinline style="max-width:100%;border-radius:8px;margin:8px 0;" src="${dataUri}"></video>`);
        continue;
      }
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
    return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', maxBuffer: 512 * 1024 });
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
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:;" />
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
  ...(report.proposal ? [`- **Reporter Proposal:** ${report.proposal}`] : []),
  ...(report.recommendation ? [`- **Recommendation (${report.recommendation.confidence}):** ${report.recommendation.action} — ${report.recommendation.why}`] : []),
  '',
  ...(claims.length > 0 ? ['## Verified Claims', '', ...claims.map((c) => `- **[${c.verdict}]** ${c.claim} — ${c.evidence}`), ''] : []),
  ...(experiments.length > 0 ? ['## Experiments', '', ...experiments.map((e) => `### ${e.title} (\`${e.branch}\`, confidence: ${e.confidence})\n\n${e.body}`), ''] : []),
  ...(openQuestions.length > 0 ? ['## Open Questions', '', ...openQuestions.map((q) => `- **${q.question}** — ${q.recommendation ?? ''}`), ''] : []),
  ...(replies.length > 0 ? ['## Draft Replies', '', ...replies.map((r) => `### ${r.decision}\n\n${r.text}`), ''] : []),
  ...(report.notes ? ['## Investigation Notes', '', String(report.notes), ''] : []),
  ...(report.unverified ? ['## Unverified', '', String(report.unverified), ''] : []),
];

const outHtml = join(baseDir, 'report.html');
const outMd = join(baseDir, 'report.md');
writeFileSync(outHtml, html, 'utf8');
writeFileSync(outMd, mdLines.join('\n'), 'utf8');
console.log(`Wrote ${outHtml} and ${outMd}`);
