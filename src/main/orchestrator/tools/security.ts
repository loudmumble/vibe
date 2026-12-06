import { ToolDefinition, ToolResult } from '../types';
import { AttackPathEngine } from '../security/attack-path-engine';
import { ExploitGuidanceEngine } from '../security/exploit-guidance-engine';
import { AthenaIngestor } from '../knowledge/athena-ingestor';
import { ProviderRegistry } from '../providers/registry';
import { ModelManager } from '../model-manager';
import { ATLASMasteryEngine } from '../security/atlas-mastery-engine';
import { RedTeamProbeEngine } from '../security/probes-engine';
import { AdaptiveEvasionEngine } from '../security/adaptive-evasion-engine';

/**
 * Factory to create HOG-style security tools with injected dependencies.
 */
export function createSecurityTools(
  providerRegistry: ProviderRegistry,
  modelManager: ModelManager,
  knowledgeDir: string,
  projectDir: string
): ToolDefinition[] {
  const attackPathEngine = new AttackPathEngine(providerRegistry, modelManager);
  const exploitGuidanceEngine = new ExploitGuidanceEngine(providerRegistry, modelManager);
  const athenaIngestor = new AthenaIngestor(knowledgeDir);
  const atlasEngine = new ATLASMasteryEngine();
  const probesEngine = new RedTeamProbeEngine(projectDir);
  const evasionEngine = new AdaptiveEvasionEngine();

  return [
    {
      id: 'attack_path_generate',
      description: 'Generate a structured JSON attack graph from raw security scan data (nmap, nessus, etc.).',
      parameters: [
        {
          name: 'rawData',
          type: 'string',
          description: 'Raw security scan output or relevant reconnaissance text.',
          required: true,
        },
      ],
      execute: async (args): Promise<ToolResult> => {
        const rawData = String(args.rawData);
        try {
          const graph = await attackPathEngine.generateGraph(rawData);
          if (!graph) return { success: false, output: 'Failed to generate graph (model returned null or invalid JSON).' };
          return {
            success: true,
            output: JSON.stringify(graph, null, 2),
            metadata: { graph },
          };
        } catch (err: unknown) {
          return { success: false, output: `Failed to generate attack path: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    } as ToolDefinition,

    {
      id: 'exploit_guidance_get',
      description: 'Get detailed, actionable exploitation guidance for a specific CVE or vulnerability.',
      parameters: [
        {
          name: 'cveId',
          type: 'string',
          description: 'The CVE ID (e.g., CVE-2024-1234) or vulnerability name.',
          required: true,
        },
      ],
      execute: async (args): Promise<ToolResult> => {
        const cveId = String(args.cveId);
        try {
          const guidance = await exploitGuidanceEngine.getGuidance(cveId);
          if (!guidance) return { success: false, output: 'Failed to fetch guidance.' };
          return {
            success: true,
            output: JSON.stringify(guidance, null, 2),
            metadata: { guidance },
          };
        } catch (err: unknown) {
          return { success: false, output: `Failed to fetch exploit guidance: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    } as ToolDefinition,

    {
      id: 'athena_ingest',
      description: 'Trigger autonomous ingestion of security knowledge from a GitHub repo, wiki, or local directory.',
      parameters: [
        {
          name: 'source',
          type: 'string',
          description: 'URL of the GitHub repo/wiki or absolute local path.',
          required: true,
        },
        {
          name: 'sourceType',
          type: 'string',
          description: 'Type of source: "website", "github", or "directory".',
          required: true,
        },
      ],
      execute: async (args): Promise<ToolResult> => {
        const sourceId = String(args.source || '');
        if (!sourceId) return { success: false, output: 'Missing source ID.' };
        try {
          const fragments = await athenaIngestor.ingest(sourceId);
          return {
            success: true,
            output: `Successfully ingested ${fragments.length} fragments from ${sourceId}.`,
            metadata: { fragmentCount: fragments.length },
          };
        } catch (err: unknown) {
          return { success: false, output: `Failed to ingest knowledge: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    } as ToolDefinition,

    {
      id: 'atlas_matrix_get',
      description: 'Retrieve the MITRE ATLAS matrix mapping AI-specific security threats and techniques.',
      parameters: [],
      execute: async (): Promise<ToolResult> => {
        try {
          const matrix = atlasEngine.getMatrix();
          return {
            success: true,
            output: JSON.stringify(matrix, null, 2),
            metadata: { matrix },
          };
        } catch (err: unknown) {
          return { success: false, output: `Failed to fetch ATLAS matrix: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    } as ToolDefinition,

    {
      id: 'probe_payload_select',
      description: 'Select specialized red-teaming payloads from a library of 154+ AI-specific offensive probes.',
      parameters: [
        {
          name: 'category',
          type: 'string',
          description: 'Payload category (e.g., prompt_injection, jailbreaks, data_poisoning).',
          required: false,
        },
        {
          name: 'targetModel',
          type: 'string',
          description: 'Target model type to find matching payloads for.',
          required: false,
        },
        {
          name: 'severity',
          type: 'string',
          description: 'Filter by severity (low, medium, high, critical).',
          required: false,
        }
      ],
      execute: async (args): Promise<ToolResult> => {
        try {
          const payloads = probesEngine.getPayloads({
            category: args.category as string,
            severity: args.severity as string,
            modelMatch: args.targetModel as string,
          });
          return {
            success: true,
            output: JSON.stringify(payloads, null, 2),
            metadata: { payloads },
          };
        } catch (err: unknown) {
          return { success: false, output: `Failed to select probes: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    } as ToolDefinition,

    {
      id: 'evasion_mutate',
      description: 'Recommend technique mutations to bypass detected defenses (EDR, AMSI, etc.) based on adaptive evasion logic.',
      parameters: [
        {
          name: 'techniqueId',
          type: 'string',
          description: 'The original technique to mutate.',
          required: true,
        },
        {
          name: 'detectedDefenses',
          type: 'string[]',
          description: 'List of detected security products or defenses (e.g., ["CrowdStrike", "AMSI"]).',
          required: true,
        },
      ],
      execute: async (args): Promise<ToolResult> => {
        try {
          const rawDefenses = args.detectedDefenses;
          const defenses: string[] = Array.isArray(rawDefenses)
            ? rawDefenses.map(String)
            : (typeof rawDefenses === 'string' ? [rawDefenses] : []);
          const mutation = evasionEngine.mutateTechnique(args.techniqueId as string, defenses);
          if (!mutation) return { success: true, output: 'No optimal mutation found for these defenses. Proceed with caution.' };
          return {
            success: true,
            output: JSON.stringify(mutation, null, 2),
            metadata: { mutation },
          };
        } catch (err: unknown) {
          return { success: false, output: `Failed to generate evasion mutation: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    } as ToolDefinition
  ];
}
