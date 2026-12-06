import type { AttackPathGraph, ProviderRequest, ProviderId } from '../types';
import { ModelManager } from '../model-manager';
import { ProviderRegistry } from '../providers/registry';
import log from 'electron-log';

/**
 * AttackPathEngine - Core HOG-style security analysis engine.
 * 
 * Transforms raw security scan data, logs, and network maps into structured 
 * attack graphs using LLMs for reasoning.
 */
export class AttackPathEngine {
  constructor(
    private providerRegistry: ProviderRegistry,
    private modelManager: ModelManager
  ) {}

  /**
   * Generates a structured attack graph from raw text data (e.g., nmap output, cve list).
   */
  async generateGraph(rawInput: string): Promise<AttackPathGraph | null> {
    const assignment = this.modelManager.getAssignment('security');
    if (!assignment) {
      log.error('[AttackPathEngine] No model assigned to security agent');
      return null;
    }

    const provider = this.providerRegistry.getProvider(assignment.provider as ProviderId);
    if (!provider) {
      log.error(`[AttackPathEngine] Provider ${assignment.provider} not found`);
      return null;
    }

    const prompt = `
You are a security architect. Analyze the follow raw security scan data and generate a structured attack graph in JSON format.

## Input Data:
${rawInput}

## Rules:
1. Identify hosts, vulnerabilities, and credential/action nodes.
2. Link them with edges showing exploit paths.
3. Determine a risk level (low, medium, high, critical).
4. Provide a concise summary.

## Output JSON Schema:
{
  "nodes": [
    { "id": "string", "type": "host|vulnerability|credential|action", "label": "string", "severity": "low|medium|high|critical" }
  ],
  "edges": [
    { "from": "id", "to": "id", "label": "string", "type": "exploits|leads_to|uses|reveals" }
  ],
  "summary": "string",
  "riskLevel": "low|medium|high|critical"
}

Respond ONLY with the JSON.
`;

    const request: ProviderRequest = {
      model: assignment.modelName,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.1,
      maxTokens: 4096,
    };

    try {
      let fullText = '';
      for await (const chunk of provider.stream(request)) {
        if (chunk.type === 'text') fullText += chunk.text;
      }

      // Basic JSON extraction
      const jsonMatch = fullText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        return JSON.parse(jsonMatch[0]) as AttackPathGraph;
      }
      return null;
    } catch (err) {
      log.error('[AttackPathEngine] Failed to generate graph:', err);
      return null;
    }
  }
}
