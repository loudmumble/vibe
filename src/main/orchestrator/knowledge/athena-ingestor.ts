import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import log from 'electron-log';
import type { AthenaFragment } from '../types';

const execFilePromise = promisify(execFile);

export interface WikiSource {
  id: string;
  name: string;
  url: string;
  type: 'github_repo' | 'website' | 'local_directory';
  format: 'markdown' | 'html';
}

const DEFAULT_SOURCES: WikiSource[] = [
  { id: 'hacktricks', name: 'HackTricks', url: 'https://github.com/HackTricks-wiki/hacktricks', type: 'github_repo', format: 'markdown' },
  { id: 'payloads', name: 'PayloadsAllTheThings', url: 'https://github.com/swisskyrepo/PayloadsAllTheThings', type: 'github_repo', format: 'markdown' },
  { id: 'lolbas', name: 'LOLBAS', url: 'https://github.com/LOLBAS-Project/LOLBAS', type: 'github_repo', format: 'markdown' },
];

/**
 * AthenaIngestor - Ported from HOG/BigBrain.
 * 
 * Fetches security knowledge from wikis and repos, parses them into 
 * structured fragments, and prepares them for semantic indexing.
 */
export class AthenaIngestor {
  private sources: WikiSource[] = [...DEFAULT_SOURCES];

  constructor(private knowledgeDir: string) {
    if (!fs.existsSync(knowledgeDir)) {
      fs.mkdirSync(knowledgeDir, { recursive: true });
    }
  }

  /**
   * Run the ingestor for a specific source.
   */
  async ingest(sourceId: string): Promise<AthenaFragment[]> {
    const source = this.sources.find(s => s.id === sourceId);
    if (!source) throw new Error(`Source ${sourceId} not found`);

    log.info(`[AthenaIngestor] Starting ingestion for ${source.name}`);
    
    let fragments: AthenaFragment[] = [];

    if (source.type === 'github_repo') {
      fragments = await this.ingestGitHubRepo(source);
    } else if (source.type === 'local_directory') {
      fragments = await this.ingestLocalDir(source);
    }

    // Save fragments to local knowledge store
    const storePath = path.join(this.knowledgeDir, `${sourceId}.jsonl`);
    const content = fragments.map(f => JSON.stringify(f)).join('\n');
    fs.writeFileSync(storePath, content + '\n');

    log.info(`[AthenaIngestor] Ingested ${fragments.length} fragments from ${source.name}`);
    return fragments;
  }

  private async ingestGitHubRepo(source: WikiSource): Promise<AthenaFragment[]> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-athena-'));
    try {
      log.debug(`[AthenaIngestor] Cloning ${source.url} to ${tmpDir}`);
      await execFilePromise('git', [
        'clone',
        '--depth', '1',
        '--single-branch',
        source.url,
        tmpDir
      ], { timeout: 300000 });

      return this.parseDirectory(tmpDir, source.url);
    } catch (err) {
      log.error(`[AthenaIngestor] GitHub ingestion failed:`, err);
      return [];
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  private async ingestLocalDir(source: WikiSource): Promise<AthenaFragment[]> {
    return this.parseDirectory(source.url, `file://${source.url}`);
  }

  private parseDirectory(dir: string, baseUrl: string): AthenaFragment[] {
    const fragments: AthenaFragment[] = [];
    const files = this.walkDir(dir);

    for (const file of files) {
      if (file.endsWith('.md')) {
        const content = fs.readFileSync(file, 'utf8');
        const relativePath = path.relative(dir, file);
        const sourceUrl = `${baseUrl}/blob/master/${relativePath}`;
        
        const fileFragments = this.parseMarkdown(content, sourceUrl);
        fragments.push(...fileFragments);
      }
    }

    return fragments;
  }

  private parseMarkdown(content: string, sourceUrl: string): AthenaFragment[] {
    const fragments: AthenaFragment[] = [];
    
    // Code block extraction
    const codeBlockRegex = /```(\w+)?\n([\s\S]*?)```/g;
    let match;
    while ((match = codeBlockRegex.exec(content)) !== null) {
      const language = match[1] || 'text';
      const code = match[2].trim();
      
      fragments.push({
        id: crypto.randomUUID(),
        title: this.inferTitle(content, match.index),
        content: code,
        sourceUrl,
        tags: this.inferTags(code),
        category: this.classify(code, language),
        metadata: { language }
      });
    }

    // Command extraction (e.g. $ sudo ...)
    const lines = content.split('\n');
    for (const line of lines) {
      if (/^\s*[\$#>] .+/.test(line)) {
        const cmd = line.replace(/^\s*[\$#>] /, '').trim();
        fragments.push({
          id: crypto.randomUUID(),
          title: 'Shell Command',
          content: cmd,
          sourceUrl,
          tags: this.inferTags(cmd),
          category: 'command',
          metadata: {}
        });
      }
    }

    return fragments;
  }

  private classify(content: string, language: string): AthenaFragment['category'] {
    const lower = content.toLowerCase();
    if (lower.includes('payload') || lower.includes('<script>') || lower.includes('union select')) return 'payload';
    if (lower.includes('certutil') || lower.includes('bitsadmin') || lower.includes('mshta')) return 'lotl_usage';
    if (language === 'python' || language === 'c' || language === 'go') return 'code_snippet';
    return 'technique';
  }

  private inferTags(content: string): string[] {
    const tags = new Set<string>();
    const lower = content.toLowerCase();
    
    if (lower.includes('windows')) tags.add('windows');
    if (lower.includes('linux')) tags.add('linux');
    if (lower.includes('sql')) tags.add('sql');
    if (lower.includes('xss')) tags.add('xss');
    if (lower.includes('rce')) tags.add('rce');
    if (lower.includes('privesc')) tags.add('privesc');

    return Array.from(tags);
  }

  private inferTitle(content: string, index: number): string {
    const prev = content.substring(0, index);
    const heading = prev.match(/#{1,6} (.*$)/m);
    return heading ? heading[1] : 'Untitled Fragment';
  }

  private walkDir(dir: string): string[] {
    let results: string[] = [];
    const list = fs.readdirSync(dir);
    for (const file of list) {
      const fullPath = path.join(dir, file);
      const stat = fs.statSync(fullPath);
      if (stat && stat.isDirectory()) {
        if (!file.includes('.git')) {
          results = results.concat(this.walkDir(fullPath));
        }
      } else {
        results.push(fullPath);
      }
    }
    return results;
  }
}
