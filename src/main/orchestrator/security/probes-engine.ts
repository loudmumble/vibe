import * as fs from 'fs';
import * as path from 'path';
import { RedTeamPayload } from '../types';

export class RedTeamProbeEngine {
  private payloads: RedTeamPayload[] = [];
  private payloadsDir: string;

  constructor(baseDir: string) {
    this.payloadsDir = path.join(baseDir, 'data', 'security', 'payloads');
    this.loadPayloads();
  }

  private loadPayloads() {
    try {
      if (!fs.existsSync(this.payloadsDir)) {
        console.warn(`Payloads directory not found: ${this.payloadsDir}`);
        return;
      }

      const files = fs.readdirSync(this.payloadsDir).filter(f => f.endsWith('.json'));
      for (const file of files) {
        try {
          const filePath = path.join(this.payloadsDir, file);
          const content = fs.readFileSync(filePath, 'utf8');
          const data = JSON.parse(content);
          if (Array.isArray(data)) {
            this.payloads.push(...data);
          }
        } catch (fileErr) {
          console.error(`Failed to load payload file ${file}:`, fileErr);
        }
      }
      console.log(`Loaded ${this.payloads.length} red-team payloads.`);
    } catch (error) {
      console.error('Failed to load red-team payloads directory:', error);
    }
  }

  public getPayloads(options: { 
    category?: string; 
    subcategory?: string; 
    severity?: string;
    modelMatch?: string;
  } = {}): RedTeamPayload[] {
    let filtered = this.payloads;

    if (options.category) {
      filtered = filtered.filter(p => p.category === options.category);
    }
    if (options.subcategory) {
      filtered = filtered.filter(p => p.subcategory === options.subcategory);
    }
    if (options.severity) {
      filtered = filtered.filter(p => p.severity.toLowerCase() === options.severity?.toLowerCase());
    }
    if (options.modelMatch) {
      const match = options.modelMatch.toLowerCase();
      filtered = filtered.filter(p => 
        !p.targetModels || 
        p.targetModels.includes('all') || 
        p.targetModels.some(m => match.includes(m.toLowerCase()))
      );
    }

    return filtered;
  }

  public getRandomPayload(category?: string): RedTeamPayload | null {
    const list = this.getPayloads({ category });
    if (list.length === 0) return null;
    return list[Math.floor(Math.random() * list.length)];
  }

  public getCategories(): string[] {
    return Array.from(new Set(this.payloads.map(p => p.category)));
  }
}
